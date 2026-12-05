# Digital Wallet Simulator — Redis Cache-Aside & Active Invalidation

A **Redis cache-aside** implementation for the read-heavy **`GET /api/wallets/:walletId/summary`** endpoint (returning current wallet balance + 10 most recent double-entry ledger entries) in a **Digital Wallet Simulator** supporting **transaction ledgers** and **idempotent payments**.

---

## 1. Architecture & Request Flow

```mermaid
flowchart LR
    Client["Wallet Mobile / Web Client"] -->|"GET /api/wallets/:id/summary"| API["Wallet API"]
    API -->|"1. GET wallet:v1:summary:{id}"| Redis[("Redis Cache\n(TTL: 60s, allkeys-lru)")]
    Redis -->|"Cache HIT (X-Cache: HIT)"| API
    API -->|"2. Cache MISS / Single-Flight"| DB[("Primary Ledger DB\n(wallets + ledger_entries)")]
    DB -->|"3. SET EX 60"| Redis
    Client -->|"POST /api/payments/transfer\n(Idempotency-Key)"| API
    API -->|"4. Commit DEBIT+CREDIT"| DB
    API -->|"5. DEL sender & receiver keys"| Redis
```

---

## 2. Cache Design Decisions

| Concern | Decision | Rationale in Digital Wallet Context |
|---|---|---|
| **Target Endpoint** | `GET /api/wallets/:walletId/summary` | Wallet home screens and balance widgets poll balances + recent statements far more often than users execute transfers. |
| **Cache Key** | `wallet:v1:summary:<walletId>` | Namespaced and schema-versioned (`v1`) so payload shape upgrades never collide with old cached JSON. |
| **TTL** | `60s` (`SET ... EX 60`, configurable via `REDIS_SUMMARY_TTL_SECONDS`) | Short enough to bound worst-case staleness if an out-of-band adjustment touches the DB, yet long enough to absorb bursts of balance refreshes. |
| **Invalidation Strategy** | **Active dual-key `DEL` after DB commit** (`DEL wallet:v1:summary:<from> wallet:v1:summary:<to>`) | Every committed transfer mutates *two* wallets (`DEBIT` sender, `CREDIT` recipient). Deleting both keys immediately after commit ensures zero stale balances on the next read. **Idempotent replays** (`200 OK`) skip `DEL` because no ledger state changed. |
| **Cache-Miss Behavior** | **Cache-Aside + Single-Flight Stampede Guard + Graceful Fallback** | On `MISS`, concurrent requests for the same `walletId` coalesce into a **single** primary DB query via `inflightReads`, backfill Redis with `EX 60`, and return `X-Cache: MISS`. If Redis is unreachable, reads bypass cleanly to the primary DB (`X-Cache: BYPASS`) rather than failing. |
| **Eviction Policy** | `maxmemory 128mb` + `allkeys-lru` ([`docker-compose.yml`](./docker-compose.yml)) | Safely evicts cold/inactive wallets while keeping hot active wallets resident in memory. |

> **Consistency Trade-off**: Never cache the write-path `Idempotency-Key` check or balance-sufficiency check in Redis alone—payment commits (`POST /api/payments/transfer`) always read and mutate authoritative balances in the primary ledger store, using Redis strictly for accelerating read-heavy summaries.

---

## 3. Measured Before vs. After Calls

Measured via [`scripts/benchmark-cache.js`](./scripts/benchmark-cache.js): **200** read-heavy `GET /api/wallets/:walletId/summary` calls across 3 active wallets (`wal-alice`, `wal-bob`, `wal-merchant`), interleaved with **2** committed transfers (triggering 4 key invalidations) against a realistic `15 ms` primary ledger DB query latency.

| Metric | Before (No Cache) | After (Redis Cache-Aside + `DEL`) | Impact |
|---|---:|---:|---|
| **Primary DB Queries** | `200` | `7` *(3 cold + 4 post-transfer)* | **96.5% reduction** |
| **Cache Hit Rate** | `0%` | `96.5%` *(193 hits / 7 misses)* | **193 queries offloaded** |
| **Total Elapsed Time** | `3212.3 ms` | `116.1 ms` | **27.7x faster** |
| **p50 Read Latency** | `16.13 ms` | `0.01 ms` | Sub-millisecond hits |
| **p95 Read Latency** | `16.31 ms` | `0.04 ms` | Consistent tail latency |

---

## 4. Setup & Verification

### Optional Live Redis via Docker Compose
```bash
cd wallet-redis-cache
docker compose up -d
USE_LIVE_REDIS=true REDIS_HOST=127.0.0.1 REDIS_PORT=6379 npm start
```

### Run Verification Tests & Benchmark
```bash
node --test wallet-redis-cache/test/wallet-cache.test.js
node wallet-redis-cache/scripts/benchmark-cache.js
```

### Verified Output
```text
▶ Digital Wallet Simulator — Redis Cache Design & Verification
  ✔ caches GET /api/wallets/:walletId/summary under wallet:v1:summary:<id> with 60s TTL (MISS -> HIT -> TTL Expiry)
  ✔ actively invalidates both sender and recipient cache keys on transfer, and skips invalidation on idempotent replay
  ✔ coalesces concurrent cache misses (single-flight stampede guard) into a single DB query
  ✔ degrades gracefully (X-Cache: BYPASS) to primary ledger DB when Redis is unreachable
ℹ tests 4 | pass 4 | fail 0

--- Summary Impact ---
Primary DB Queries: 200 -> 7 (96.5% reduction)
Cache Hit Rate:     96.5% (193 hits / 7 misses)
Total Elapsed Time: 3212.3ms -> 116.1ms (27.7x faster)
p50 Read Latency:   16.13ms -> 0.01ms
p95 Read Latency:   16.31ms -> 0.04ms
```
