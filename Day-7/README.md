# Day 7 — Docker Compose & Dependencies: Digital Wallet Simulator (Transaction Ledger & Idempotent Payments)

A multi-container **Docker Compose** architecture and **Digital Wallet Simulator** service implementing an **append-only double-entry transaction ledger** (`DEBIT` / `CREDIT`) and **idempotent payment processing** (`Idempotency-Key` deduplication), engineered with environment variable configuration, named persistent volumes, container health checks, and dependency readiness gating.

---

## 1. Architecture & Compose Topology

```mermaid
flowchart LR
    Client["Payment Client / API Consumer"] -->|POST /payments/transfer\nIdempotency-Key| App["wallet-app\n(Node.js 22 / Express)"]
    App -->|depends_on:\ncondition: service_healthy| DB["ledger-db\n(PostgreSQL 16 Alpine)"]
    DB -->|healthcheck:\npg_isready| App
    DB --- PGVol[("Named Volume:\nwallet_ledger_pgdata\n(/var/lib/postgresql/data)")]
    App --- AppVol[("Named Volume:\nwallet_ledger_appdata\n(/data/ledger)")]
```

### Services & Volumes Defined in [docker-compose.yml](file:///Users/prithvisingh/Documents/DailyAssignment/Day-7/docker-compose.yml)

| Resource | Type | Role in Digital Wallet Simulator |
|---|---|---|
| `ledger-db` | Service (`postgres:16-alpine`) | Primary relational store for `wallets`, `transfers`, `ledger_entries`, and `idempotency_records`, initialized via [db/init.sql](file:///Users/prithvisingh/Documents/DailyAssignment/Day-7/db/init.sql). |
| `wallet-app` | Service (Built from [Dockerfile](file:///Users/prithvisingh/Documents/DailyAssignment/Day-7/Dockerfile)) | Express API serving wallet balances, double-entry transaction ledger queries, and idempotent payment transfers. |
| `wallet_ledger_pgdata` | Named Volume | Persists PostgreSQL database tables across `docker compose down` and container restarts. |
| `wallet_ledger_appdata` | Named Volume | Persists durable application ledger state (`/data/ledger/ledger-state.json`) across container recreation. |

---

## 2. Key Design Decisions

1. **Dependency Readiness (`depends_on` + `condition: service_healthy`)**:
   - In financial ledger systems, starting the payment API before the database is ready causes failed transactions or inconsistent state during cold boot.
   - `ledger-db` runs a native `pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}` health check every `5s`.
   - `wallet-app` declares `depends_on: ledger-db: condition: service_healthy` so Docker Compose waits until PostgreSQL is actively accepting connections before starting the application container.
   - Additionally, `wallet-app` enforces an internal readiness guard (`requireDependencyReady` in [src/app.js](file:///Users/prithvisingh/Documents/DailyAssignment/Day-7/src/app.js)) returning `503 Service Unavailable` (`DEPENDENCY_NOT_READY`) if a request arrives before storage/DB readiness completes.

2. **Container Health Checks on Both Layers**:
   - **Database layer**: `pg_isready` verifies SQL engine readiness.
   - **Application layer**: `wallet-app` defines a `healthcheck` probing `GET http://127.0.0.1:3007/health`, which verifies both database readiness and persistent volume mount status (`200 OK` vs `503 Service Unavailable`).

3. **Environment Variables & Secret Hygiene**:
   - Connection parameters (`DB_HOST`, `DB_PORT`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `APP_PORT`, `DEFAULT_CURRENCY`, `LEDGER_STORAGE_PATH`) are externalized via environment variable interpolation in `docker-compose.yml` with documented templates in [.env.example](file:///Users/prithvisingh/Documents/DailyAssignment/Day-7/.env.example).
   - Actual `.env` files are excluded in [.gitignore](file:///Users/prithvisingh/Documents/DailyAssignment/Day-7/.gitignore) and [.dockerignore](file:///Users/prithvisingh/Documents/DailyAssignment/Day-7/.dockerignore).

4. **Named Volumes & Atomic Write-Ahead Persistence**:
   - Both `wallet_ledger_pgdata` and `wallet_ledger_appdata` are declared as explicit top-level Docker **named volumes** so wallet balances, double-entry ledger entries, and idempotency keys survive container restarts.
   - `PersistentLedgerStore` ([src/ledgerStore.js](file:///Users/prithvisingh/Documents/DailyAssignment/Day-7/src/ledgerStore.js)) writes state atomically via write-to-temp-and-rename (`fs.writeFileSync(tmp)` + `fs.renameSync(tmp, storagePath)`), preventing partial writes on abrupt container termination.

5. **Double-Entry Ledger & Idempotent Payments (`Idempotency-Key`)**:
   - Every `POST /payments/transfer` requires an `Idempotency-Key` header and records two balanced ledger rows (`DEBIT` on sender, `CREDIT` on receiver).
   - **Network Retry Safety**: Re-sending a transfer with the same `Idempotency-Key` and identical payload returns `200 OK` (`idempotentReplay: true`) with the cached receipt without debiting the sender twice.
   - **Payload Tamper Protection**: Re-using an existing `Idempotency-Key` with a different amount or recipient is rejected with `409 Conflict` (`IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`).

---

## 3. Setup, Startup & Persistence Verification

### Quick Start with Docker Compose
```bash
cd Day-7
cp .env.example .env
docker compose up -d --build
docker compose ps
```

### API Usage Examples

#### 1. Check Service & Dependency Readiness (`GET /health`)
```bash
curl -s http://localhost:3007/health | jq
```

#### 2. Execute an Idempotent Payment Transfer (`POST /payments/transfer`)
```bash
curl -i -X POST http://localhost:3007/payments/transfer \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: idem-order-2026-0001" \
  -d '{
    "fromWalletId": "wal-alice",
    "toWalletId": "wal-merchant",
    "amountCents": 12500,
    "currency": "USD",
    "description": "Annual Cloud Subscription"
  }'
```
- **First execution**: Returns `201 Created` (`idempotentReplay: false`), debits `wal-alice` from `50000` to `37500` cents, credits `wal-merchant` from `100000` to `112500` cents, and appends `DEBIT` + `CREDIT` ledger entries.
- **Retry with same `Idempotency-Key`**: Returns `200 OK` (`idempotentReplay: true`) with `wal-alice` still at `37500` cents (no double charge).

#### 3. Verify Persistence Across Container Restart
```bash
docker compose restart wallet-app
curl -s http://localhost:3007/wallets/wal-alice | jq
curl -s http://localhost:3007/ledger | jq
```

---

## 4. Automated Verification Evidence

Run the automated verification suite testing Compose structure, startup dependency readiness (`503` -> `200`), double-entry ledger accounting, idempotent payment replay/conflict handling, and persistence across simulated container restarts:

```bash
node Day-7/test/verify-wallet-compose.test.js
```

### Verified Test Output
```text
=== Day 7 Verification Suite: Digital Wallet Simulator & Docker Compose ===

✔ [PASS 1] docker-compose.yml configures environment variables, named volumes, healthchecks, and service_healthy dependency readiness
✔ [PASS 2] Service enforces dependency readiness (503 before DB ready, 200 healthy once dependency is ready)
✔ [PASS 3] POST /payments/transfer atomically updates wallet balances and records paired DEBIT/CREDIT ledger entries
✔ [PASS 4] Idempotency-Key deduplicates network retries without double-charging (200) and blocks payload tampering (409)
✔ [PASS 5] Named volume persistence verified: wallet balances, ledger entries, and idempotency keys survive container restarts

All 5/5 verification scenarios passed successfully!
```
