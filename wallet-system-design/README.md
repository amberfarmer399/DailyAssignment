# System Design Fundamentals — Digital Wallet Simulator (Transaction Ledger & Idempotent Payments)

A component-level architecture design and runnable simulation for a **Digital Wallet Simulator** supporting **ACID double-entry transaction ledgers** (`DEBIT`/`CREDIT`) and **idempotent payments** (`Idempotency-Key`), explicitly defining the **API**, **Database**, **Cache & Queue justifications**, **Primary Bottleneck**, **Failure Boundaries**, and **Scaling Strategy**.

---

## 1. Component-Level Architecture Diagram

```mermaid
flowchart TB
    Client["Mobile / Web Wallet Clients\n(sends Idempotency-Key)"] -->|"HTTPS / TLS 1.3"| Gateway["API Gateway / Load Balancer\n(JWT Auth, Rate Limit, Routing)"]
    Gateway -->|"Stateless Round-Robin"| API["Wallet & Ledger API Fleet\n(POST /payments/transfer, GET /wallets/:id/summary)"]

    subgraph HardBoundary ["Hard Failure Boundary (Synchronous Money Movement)"]
        API -->|"ACID TX: Ordered Row Locks +\nDEBIT/CREDIT + Outbox Row"| PrimaryDB[("Primary Ledger DB\n(PostgreSQL ACID Primary)")]
    end

    PrimaryDB -->|"Async Streaming Replication"| ReadReplica[("Ledger Read Replicas\n(Statement & History Queries)")]

    subgraph SoftReadBoundary ["Soft Failure Boundary (Read Acceleration)"]
        API -->|"Cache-Aside GET / Dual-Key DEL\n(wallet:v1:summary:<id>, 60s TTL)"| Redis[("Redis Cache Cluster\n(allkeys-lru)")]
        API -.->|"Fallback on Miss / Redis Outage"| ReadReplica
    end

    subgraph SoftAsyncBoundary ["Soft Failure Boundary (Async Side Effects)"]
        PrimaryDB -->|"Transactional Outbox Relay\n(outbox_events)"| Queue["Message Broker\n(Kafka / RabbitMQ)"]
        Queue --> Workers["Receipt, Webhook & Fraud Workers"]
        Workers -->|"Poison / Retry Exhausted"| DLQ["Dead-Letter Queue (DLQ)"]
    end
```

---

## 2. Architectural Components & Justifications

| Pillar | Design Choice | Why It Fits the Digital Wallet Context |
|---|---|---|
| **API Layer** | Stateless horizontally scaled REST API (`POST /payments/transfer`, `GET /wallets/:id/summary`) behind an API Gateway. | Enforces `Idempotency-Key` SHA-256 payload fingerprinting, JWT auth, and rate limiting. Stateless nodes scale linearly behind the load balancer. |
| **Database** | **PostgreSQL (ACID Primary + Read Replicas)** storing `wallets`, `transfers`, append-only `ledger_entries`, `idempotency_records`, and `outbox_events`. | Money movement requires strict ACID atomicity (`CHECK balance_cents >= 0`, `UNIQUE idempotency_key`). Acquiring `SELECT ... FOR UPDATE` locks in **deterministic sorted `wallet_id` order** prevents AB/BA deadlocks when Alice and Bob pay each other concurrently. |
| **Cache (Justified)** | **Redis Cache-Aside** for `GET /wallets/:id/summary` (`wallet:v1:summary:<id>`, `60s` TTL) with active dual-key `DEL` after commit. | Wallet home screens poll balances/recent entries 20–50x more often than writes. Caching offloads >95% of read traffic while writes *never* rely on Redis as source of truth. |
| **Queue (Justified)** | **Transactional Outbox → Message Queue → Workers + DLQ** for receipt emails/push notifications, merchant webhooks, and fraud analytics. | Third-party email/SMS gateways are slow and flaky. Committing an `outbox_events` row in the same DB transaction decouples notifications from payment latency and guarantees at-least-once delivery without dual-write bugs. |

---

## 3. Bottleneck, Failure Boundaries & Scaling Option

### Primary Bottleneck: Hot-Account Single-Row Write Contention
- During flash sales or bill-pay spikes, thousands of customers pay a single popular merchant wallet (`wal-merchant`) simultaneously.
- Every transfer must lock `wal-merchant`'s row in `wallets`, serializing all concurrent transactions behind a **single primary DB row lock**, causing lock wait timeouts and tail-latency spikes even when API servers and CPU are idle.

### Failure Boundaries
1. **Hard Boundary (API + Primary Ledger DB)**:
   - If the Primary Ledger DB is unreachable, `POST /payments/transfer` **fails fast with `503 PRIMARY_LEDGER_UNAVAILABLE`**. The system never buffers unpersisted money transfers in memory.
2. **Soft Boundary 1 (Redis Cache Outage)**:
   - If Redis fails, `GET /wallets/:id/summary` catches the error and degrades cleanly to the Read Replica (`READ_REPLICA_BYPASS`), and transfer commits proceed without rolling back if `DEL` fails (bounded by `60s` TTL).
3. **Soft Boundary 2 (Queue / Notification Worker Outage)**:
   - If the message broker or receipt workers go down, payments **still commit atomically** to `wallets` + `outbox_events` (`status: PENDING`). Once workers recover, `drainOutbox()` delivers every pending receipt with zero data loss; poison messages isolate into the **DLQ**.

### Scaling Option: Sharded Merchant Settlement Buckets (+ Horizontal Wallet Sharding)
- **Write Scaling (Breaks Hot-Merchant Bottleneck)**: Split hot merchant accounts into **`N` sub-bucket rows** (e.g., `wal-merchant#0` through `wal-merchant#7`) selected by hashing `Idempotency-Key`, spreading concurrent writes across `N` independent row locks (~`8x` contention reduction). A periodic background sweeper consolidates sub-bucket balances back into `wal-merchant` with exact zero-cent conservation, while `GET /wallets/wal-merchant/summary` aggregates `settledBalance + pendingShardCents`.
- **Long-Term Horizontal Scaling**: Partition customer wallets across PostgreSQL shards by `wallet_id` (consistent hashing) with saga/2PC coordination only for cross-shard transfers, paired with Read Replicas + Redis for linear read scaling.

---

## 4. Setup & Verification

Run the architectural simulator test suite verifying deadlock-free lock ordering, hard/soft failure boundaries, and hot-merchant sharded settlement scaling:

```bash
node --test wallet-system-design/test/system-design.test.js
```

### Verified Output
```text
▶ Digital Wallet Simulator — Component System Design Verification
  ✔ enforces deterministic row-lock ordering (deadlock prevention), double-entry ledger, and idempotency (2.151167ms)
  ✔ isolates failure boundaries: Redis & Queue outages do NOT break payments, while Primary DB outage fails fast (503) (0.44475ms)
  ✔ scales hot-merchant write bottleneck via 8 sharded settlement buckets with exact money conservation (1.925667ms)
✔ Digital Wallet Simulator — Component System Design Verification (5.106625ms)
ℹ tests 3 | pass 3 | fail 0
```
