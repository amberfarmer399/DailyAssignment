# Day-10 — Testing Strategy: IoT Energy Dashboard (Sensor Readings & Anomaly Alerts)

A focused **unit + API integration testing strategy** for an **IoT Energy Dashboard** ingesting smart-meter telemetry (`watts`, `durationMinutes`, `timestampIso`), accumulating watt-hour (`Wh`) totals, and dispatching anomaly alerts (`CRITICAL_OVERLOAD`, `SPIKE_ANOMALY`, `POWER_DROP_OUTAGE`).

---

## 1. Testing Strategy & Coverage Matrix

- **Test Setup & Isolation**: Every test block uses Node's `beforeEach()` hook to instantiate a clean `EnergyMonitorService` or `createEnergyApp()` with deterministic sensor limits (`maxWatts`), freshness windows (`15 min`), and alert cooldown windows (`10 min`) so telemetry state and alerts never leak across tests.
- **Assertions**: Strict assertions via `node:assert/strict` verify exact HTTP status codes, domain error codes (`INVALID_READING`, `SENSOR_NOT_FOUND`, `STALE_TELEMETRY_DROPPED`), accumulated `totalEnergyWh`, and alert payloads/suppression flags.

| Layer | Test File & Case | What It Asserts | Bugs Prevented |
|---|---|---|---|
| **Unit (Edge Case 1)** | [`test/unit-edge-cases.test.js`](./test/unit-edge-cases.test.js) — Exact Rated Limit & Rolling Spike | `5000W` on a `5000W` circuit yields `alert: null`; `5001W` fires `CRITICAL_OVERLOAD`; `2600W` over a `1000W` 3-sample baseline fires `SPIKE_ANOMALY`. | Off-by-one `>=` boundary false alarms at rated peak load; missed sudden spikes occurring below the hard circuit breaker limit. |
| **Unit (Edge Case 2)** | [`test/unit-edge-cases.test.js`](./test/unit-edge-cases.test.js) — Duplicate Retry & Stale Lag | Identical `(sensorId, timestampIso)` returns `DUPLICATE_IGNORED` without increasing `totalEnergyWh`; packets `> 15 min` behind latest timestamp throw `409 STALE_TELEMETRY_DROPPED`. | Double-counted energy billing from MQTT/cellular retries; corrupted rolling anomaly baselines from delayed packets arriving after reconnect. |
| **Unit (Edge Case 3)** | [`test/unit-edge-cases.test.js`](./test/unit-edge-cases.test.js) — Negative Input, Drop Outage & Cooldown | `watts < 0` throws `400 INVALID_READING`; sudden drop from `>= 500W` to `0W` fires `POWER_DROP_OUTAGE`; repeat overloads within `10 min` set `alertSuppressed: true` (`COOLDOWN_ACTIVE`). | Corrupted negative energy totals from faulty sensor calibration; missed breaker trips; alert storms flooding dashboard operators during sustained overloads. |
| **Integration (API Route)** | [`test/api-integration.test.js`](./test/api-integration.test.js) — `POST /api/sensors/:sensorId/readings` → `GET /api/dashboard/summary` | Verifies full Express route params, JSON middleware, centralized error handling (`201`, `200` replay, `404` unknown sensor, `400` negative watts), and aggregated fleet totals (`3800 Wh`, `1` active alert). | Broken route parameter binding, mismatched HTTP status codes, swallowed validation errors, or state drift between ingestion and dashboard summary queries. |

---

## 2. Documented Assumptions

1. **UTC Timestamp Synchronization**: IoT sensors emit ISO-8601 UTC timestamps (`timestampIso`); clock skew beyond `15 minutes` is intentionally treated as stale telemetry (`STALE_TELEMETRY_DROPPED`) rather than silently merged.
2. **Constant Interval Power Approximation**: Energy per reading is computed as `Wh = (watts * durationMinutes) / 60`, rounded to two decimal places (`durationMinutes` defaults to `5` when omitted).
3. **Registered Sensor Fleet**: Only pre-registered sensors (`hvac-main-01`, `ev-charger-02`, `server-rack-03`) may ingest readings; unknown `sensorId`s are rejected with `404 SENSOR_NOT_FOUND`.
4. **In-Memory Store Fidelity**: The integration test exercises the real Express middleware, route matching, validation, and error-handling pipeline in memory for fast, deterministic CI execution (database persistence / concurrent multi-node locking would be verified in a separate containerized DB suite).

---

## 3. Documented Failure Case (Off-by-One Overload Boundary)

- **Scenario**: A developer changes the overload check in [`src/energyMonitor.js`](./src/energyMonitor.js) from `watts > sensor.maxWatts` to `watts >= sensor.maxWatts` (simulated via `simulateBoundaryBug: true` in [`test/failure-case-demo.test.js`](./test/failure-case-demo.test.js)).
- **Impact**: An HVAC unit operating safely at its exact rated peak (`5000W` on a `5000W` circuit) falsely triggers a `CRITICAL_OVERLOAD` alert, causing operator alert fatigue.
- **How the Test Catches It**: Running `npm run test:failure-demo` fails immediately with exit code `1`:
  ```text
  ✖ FAILURE CASE DEMO: catches off-by-one >= overload bug at exact 5000W rated load (2.497125ms)
    AssertionError [ERR_ASSERTION]: Expected no alert at exact 5000W rated capacity, but off-by-one bug fired CRITICAL_OVERLOAD
    + actual - expected

    + {
    +   alertId: 'alt-1',
    +   location: 'Floor 1 HVAC',
    +   reason: 'Load 5000W exceeded circuit limit of 5000W',
    +   sensorId: 'hvac-main-01',
    +   severity: 'CRITICAL',
    +   triggeredAtIso: '2026-12-04T09:00:00.000Z',
    +   type: 'CRITICAL_OVERLOAD',
    +   watts: 5000
    + }
    - null
  FAILURE_DEMO_EXIT=1
  ```

---

## 4. How We Tested the Result (Verification Evidence)

Executed using Node's built-in test runner (`node --test`):
```bash
node --test iot-energy-testing/test/unit-edge-cases.test.js iot-energy-testing/test/api-integration.test.js
node --test iot-energy-testing/test/failure-case-demo.test.js
```

### Verified Passing Suite Output
```text
▶ IoT Energy Dashboard — API Route Integration Test
  ✔ ingests telemetry, fires anomaly alert, deduplicates retries, validates errors, and updates GET /api/dashboard/summary (26.700709ms)
✔ IoT Energy Dashboard — API Route Integration Test (27.914542ms)
▶ IoT Energy Dashboard — Unit Tests for 3 Business-Rule Edge Cases
  ✔ Edge Case 1: does not false-alarm at exact maxWatts (5000W), triggers CRITICAL_OVERLOAD at 5001W, and detects >=2.5x baseline spikes (9.047916ms)
  ✔ Edge Case 2: deduplicates identical sensor timestamps idempotently and drops stale out-of-order telemetry (>15 min old) (0.302541ms)
  ✔ Edge Case 3: rejects negative watts, flags sudden drop to 0W outage, and suppresses repeated alerts during 10-min cooldown (0.169708ms)
✔ IoT Energy Dashboard — Unit Tests for 3 Business-Rule Edge Cases (10.041ms)
ℹ tests 4
ℹ suites 2
ℹ pass 4
ℹ fail 0
```
