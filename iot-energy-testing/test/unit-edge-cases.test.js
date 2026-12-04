'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EnergyMonitorService } = require('../src/energyMonitor');

describe('IoT Energy Dashboard — Unit Tests for 3 Business-Rule Edge Cases', () => {
  let monitor;

  // Test Setup: fresh isolated monitor before every unit test so state/alerts never leak
  beforeEach(() => {
    monitor = new EnergyMonitorService({
      sensors: [
        { sensorId: 'hvac-main-01', location: 'Floor 1 HVAC', maxWatts: 5000 }
      ],
      maxStaleLagMs: 15 * 60 * 1000,
      alertCooldownMs: 10 * 60 * 1000
    });
  });

  /**
   * EDGE CASE 1: Exact Rated Circuit Capacity vs. Overload & Rolling Baseline Spike
   * Bugs Prevented:
   * - Off-by-one boundary error (`>=` instead of `>`) causing false-positive CRITICAL_OVERLOAD
   *   alerts whenever an HVAC unit runs safely at its exact 5000W rated peak.
   * - Missed subtle anomalies below maxWatts (e.g., 3000W sudden jump over a 1000W baseline).
   */
  it('Edge Case 1: does not false-alarm at exact maxWatts (5000W), triggers CRITICAL_OVERLOAD at 5001W, and detects >=2.5x baseline spikes', () => {
    // Reading at exact 5000W rated ceiling -> must NOT trigger CRITICAL_OVERLOAD
    const exactLimit = monitor.ingestReading({
      sensorId: 'hvac-main-01',
      watts: 5000,
      durationMinutes: 6,
      timestampIso: '2026-12-04T09:00:00.000Z'
    });
    assert.equal(exactLimit.status, 'RECORDED');
    assert.equal(exactLimit.alert, null, 'Exact 5000W rated load must not raise false overload');

    // Reading at 5001W (1W over limit) -> MUST trigger CRITICAL_OVERLOAD
    const overLimit = monitor.ingestReading({
      sensorId: 'hvac-main-01',
      watts: 5001,
      durationMinutes: 6,
      timestampIso: '2026-12-04T09:05:00.000Z'
    });
    assert.ok(overLimit.alert);
    assert.equal(overLimit.alert.type, 'CRITICAL_OVERLOAD');
    assert.equal(overLimit.alert.severity, 'CRITICAL');

    // Separate sensor testing >=2.5x rolling spike below maxWatts
    const spikeMonitor = new EnergyMonitorService({
      sensors: [{ sensorId: 'pump-01', location: 'Basement Pump', maxWatts: 5000 }]
    });
    spikeMonitor.ingestReading({ sensorId: 'pump-01', watts: 1000, timestampIso: '2026-12-04T09:00:00.000Z' });
    spikeMonitor.ingestReading({ sensorId: 'pump-01', watts: 1000, timestampIso: '2026-12-04T09:05:00.000Z' });
    spikeMonitor.ingestReading({ sensorId: 'pump-01', watts: 1000, timestampIso: '2026-12-04T09:10:00.000Z' });

    const spike = spikeMonitor.ingestReading({
      sensorId: 'pump-01',
      watts: 2600, // 2.6x of 1000W baseline, still under 5000W hard limit
      timestampIso: '2026-12-04T09:15:00.000Z'
    });
    assert.ok(spike.alert);
    assert.equal(spike.alert.type, 'SPIKE_ANOMALY');
  });

  /**
   * EDGE CASE 2: Duplicate MQTT/Cellular Retries & Stale Out-of-Order Telemetry
   * Bugs Prevented:
   * - Inflated kWh energy billing/totals when a sensor retries an unacknowledged reading.
   * - Corrupted anomaly baselines caused by delayed packets arriving hours late after reconnect.
   */
  it('Edge Case 2: deduplicates identical sensor timestamps idempotently and drops stale out-of-order telemetry (>15 min old)', () => {
    const first = monitor.ingestReading({
      sensorId: 'hvac-main-01',
      watts: 1200,
      durationMinutes: 60, // 1200 Wh
      timestampIso: '2026-12-04T10:00:00.000Z'
    });
    assert.equal(first.status, 'RECORDED');
    assert.equal(first.totalEnergyWh, 1200);

    // Retry of the exact same reading -> ignored idempotently, totalEnergyWh stays 1200 Wh
    const duplicate = monitor.ingestReading({
      sensorId: 'hvac-main-01',
      watts: 1200,
      durationMinutes: 60,
      timestampIso: '2026-12-04T10:00:00.000Z'
    });
    assert.equal(duplicate.status, 'DUPLICATE_IGNORED');
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.totalEnergyWh, 1200);

    // Delayed packet from 20 minutes earlier (09:40 vs latest 10:00 -> > 15 min lag) -> dropped
    assert.throws(
      () =>
        monitor.ingestReading({
          sensorId: 'hvac-main-01',
          watts: 900,
          durationMinutes: 5,
          timestampIso: '2026-12-04T09:40:00.000Z'
        }),
      (err) => err.code === 'STALE_TELEMETRY_DROPPED' && err.status === 409
    );
  });

  /**
   * EDGE CASE 3: Negative Wattage Rejection, Power-Drop Outage & Alert Storm Cooldown
   * Bugs Prevented:
   * - Corrupting dashboard energy totals with negative sensor calibration noise.
   * - Missing sudden breaker trips (active load dropping straight to 0W).
   * - Pager/dashboard alert storms firing hundreds of duplicate alerts during a sustained overload.
   */
  it('Edge Case 3: rejects negative watts, flags sudden drop to 0W outage, and suppresses repeated alerts during 10-min cooldown', () => {
    // 1. Negative reading rejected
    assert.throws(
      () =>
        monitor.ingestReading({
          sensorId: 'hvac-main-01',
          watts: -150,
          timestampIso: '2026-12-04T11:00:00.000Z'
        }),
      (err) => err.code === 'INVALID_READING' && err.status === 400
    );

    // 2. Sustained overload at 11:00 fires CRITICAL_OVERLOAD
    const firstOverload = monitor.ingestReading({
      sensorId: 'hvac-main-01',
      watts: 5600,
      timestampIso: '2026-12-04T11:00:00.000Z'
    });
    assert.equal(firstOverload.alert.type, 'CRITICAL_OVERLOAD');
    assert.equal(firstOverload.alertSuppressed, false);

    // 3. Another overload 4 minutes later (inside 10-min cooldown) -> reading recorded, alert suppressed
    const cooledOverload = monitor.ingestReading({
      sensorId: 'hvac-main-01',
      watts: 5700,
      timestampIso: '2026-12-04T11:04:00.000Z'
    });
    assert.equal(cooledOverload.status, 'RECORDED');
    assert.equal(cooledOverload.alert, null);
    assert.equal(cooledOverload.alertSuppressed, true);
    assert.equal(cooledOverload.suppressionReason, 'COOLDOWN_ACTIVE');

    // 4. Sudden drop from 5700W to 0W -> triggers distinct POWER_DROP_OUTAGE alert
    const dropOutage = monitor.ingestReading({
      sensorId: 'hvac-main-01',
      watts: 0,
      timestampIso: '2026-12-04T11:05:00.000Z'
    });
    assert.ok(dropOutage.alert);
    assert.equal(dropOutage.alert.type, 'POWER_DROP_OUTAGE');
  });
});
