# Daily Engineering Assignments

A structured collection of backend, frontend, DevOps, networking, testing, caching, and security engineering assignments completed daily. Each task is self-contained with working code, verification tests/demos, and design documentation.

---

## Completed Tasks Index

| # | Topic | Domain Context | Location | Key Highlights |
|---:|---|---|---|---|
| **1** | **MongoDB Schema Design & Indexing** | Clinic Appointment System | [`mongo/setup.js`](./mongo/setup.js) | Patient & appointment JSON Schema validators, reference modeling, and workload-focused indexes. |
| **2** | **Express Middleware & Validation** | Movie Discovery API | [`app.js`](./app.js), [`test/app.test.js`](./test/app.test.js) | Custom Express request validation middleware and centralized JSON error handling. |
| **3** | **Express Middleware, Tracing & Error Handling** | Library Lending System | [`src/app.js`](./src/app.js), [`test/test.js`](./test/test.js) | `X-Request-Id` tracing, structured JSON latency logging, route input validation, holds, and overdue reminders. |
| **4** | **React State & Component Design** | Warehouse Inventory Manager | [`src/InventoryManagerView.js`](./src/InventoryManagerView.js), [`src/components/InventoryComponents.js`](./src/components/InventoryComponents.js) | Lifted parent state vs. local modal state, 3 reusable components (`StatusBadge`, `ThresholdControl`, `ReplenishmentOrderModal`), loading/empty/error states, and SSR tests. |
| **5** | **Authentication & Authorization (JWT & RBAC)** | Travel Itinerary Planner | [`travel-itinerary-auth/`](./travel-itinerary-auth/README.md) | Salted `scrypt` password hashing, HS256 JWT login (`15m` expiry), protected routes, owner/editor/viewer/admin checks, and threat note. |
| **6** | **Docker Compose & Dependencies** | Digital Wallet Simulator | [`wallet-compose-ledger/`](./wallet-compose-ledger/README.md) | Multi-container Postgres + Express Compose stack, env vars, named volumes, `pg_isready` & `/health` checks, `service_healthy` readiness, double-entry ledger, and idempotent payments. |
| **7** | **CI Pipeline (GitHub Actions)** | Restaurant Reservation System | [`restaurant-reservation-ci/`](./restaurant-reservation-ci/README.md), [`.github/workflows/restaurant-reservation-ci.yml`](./.github/workflows/restaurant-reservation-ci.yml) | Automated `push`/`pull_request` CI across Node 20 & 22 (`npm ci`, static lint, party-size/availability/cancellation tests, and failing-test merge gate). |
| **8** | **Linux Troubleshooting** | Personal Finance Tracker | [`finance-tracker-linux-ops/`](./finance-tracker-linux-ops/README.md) | 5 Linux inspection commands (processes, disk, ports, permissions, logs), live `EADDRINUSE` port-conflict recovery, and read-only alert log (`EACCES`) edge case. |
| **9** | **Request Path, DNS/TCP/TLS, HTTP & CORS** | Travel Itinerary Planner | [`travel-itinerary-network/`](./travel-itinerary-network/README.md) | Browser-to-server request path trace, live reproduction & diagnosis of `403 CORS_HEADER_NOT_ALLOWED` preflight failure on `X-Collaborator-Role`, and verified `204`/`201` fix. |
| **10** | **Testing Strategy (Unit & API Integration)** | IoT Energy Dashboard | [`iot-energy-testing/`](./iot-energy-testing/README.md) | 3 business-rule edge-case unit tests (exact `5000W` boundary & spikes, duplicate/stale telemetry, negative watts + drop outage + cooldown), API integration test, and off-by-one failure demo. |
| **11** | **Redis Caching & Invalidation** | Digital Wallet Simulator | [`wallet-redis-cache/`](./wallet-redis-cache/README.md) | Cache-aside on `GET /api/wallets/:id/summary` (`wallet:v1:summary:<id>`, `60s` TTL), dual-key `DEL` invalidation, stampede coalescing, graceful fallback, and measured benchmark (`96.5%` fewer DB queries, `27.7x` faster). |
| **12** | **Security Review & Threat Modeling** | Personal Finance Tracker | [`finance-security-review/`](./finance-security-review/README.md) | Threat model (5 assets, 3 threats & mitigations), BOLA/IDOR Before/After fix, SQL/CSV/CRLF injection & PAN redaction defenses, and env secret hygiene. |
| **13** | **WebSockets & Realtime Events** | Travel Itinerary Planner | [`travel-itinerary-realtime/`](./travel-itinerary-realtime/README.md) | RFC 6455 WebSocket collaboration hub with live stop broadcasts, token/role auth, exponential-backoff reconnect (`DELTA_REPLAY` / `FULL_SNAPSHOT`), and `eventId`/`baseVersion` deduplication & stale guards. |
| **14** | **File Upload & Storage** | IoT Energy Dashboard | [`iot-energy-file-upload/`](./iot-energy-file-upload/README.md) | Safe upload pipeline with MIME/size/magic-byte & CSV validation, UUID object keys, quarantine-to-private storage separation, site/role access checks, and guaranteed rollback cleanup. |
| **15** | **System Design Fundamentals** | Digital Wallet Simulator | [`wallet-system-design/`](./wallet-system-design/README.md) | Component architecture (API, ACID Primary DB + Read Replicas, Redis cache, Transactional Outbox queue/DLQ), failure boundaries, and hot-merchant sharded settlement scaling simulator. |
| **17** | **GenAI Prompt Engineering** | Personal Finance Tracker | [`finance-genai-prompts/`](./finance-genai-prompts/README.md) | Structured JSON prompt workflow with enum constraints, 3 few-shot examples, refusal/uncertainty rules, 3-prompt comparison (`V1 0% -> V2 40% -> V3 100%`), and memo prompt-injection edge case. |

---

## Quick Verification Commands

Run `npm install` once at the repository root, then verify any assignment:

```bash
# Task 3 & 4 — Library Lending & React Inventory Manager
npm test
npm run test:library

# Task 5 — Travel Itinerary Auth & RBAC
node travel-itinerary-auth/test/auth-itinerary.test.js

# Task 6 — Digital Wallet Docker Compose & Ledger
node wallet-compose-ledger/test/verify-wallet-compose.test.js

# Task 7 — Restaurant Reservation CI Pipeline
node restaurant-reservation-ci/scripts/lint.js && node --test restaurant-reservation-ci/test/reservation.test.js

# Task 8 — Personal Finance Tracker Linux Ops
node --test finance-tracker-linux-ops/test/finance-ops.test.js

# Task 9 — Travel Itinerary Request Path & CORS
node travel-itinerary-network/scripts/reproduce-cors-failure.js && node --test travel-itinerary-network/test/network-path.test.js

# Task 10 — IoT Energy Dashboard Testing Strategy
node --test iot-energy-testing/test/unit-edge-cases.test.js iot-energy-testing/test/api-integration.test.js

# Task 11 — Digital Wallet Redis Cache & Benchmark
node --test wallet-redis-cache/test/wallet-cache.test.js && node wallet-redis-cache/scripts/benchmark-cache.js

# Task 12 — Personal Finance Tracker Security Review
node finance-security-review/scripts/security-audit-demo.js && node --test finance-security-review/test/security-review.test.js

# Task 13 — Travel Itinerary Planner Realtime WebSockets
node --test travel-itinerary-realtime/test/realtime-itinerary.test.js

# Task 14 — IoT Energy Dashboard Safe File Upload & Storage
node --test iot-energy-file-upload/test/file-upload.test.js

# Task 15 — Digital Wallet Simulator System Design
node --test wallet-system-design/test/system-design.test.js

# Task 17 — Personal Finance Tracker GenAI Prompt Engineering
node finance-genai-prompts/scripts/compare-prompts.js && node --test finance-genai-prompts/test/prompt-workflow.test.js
```
