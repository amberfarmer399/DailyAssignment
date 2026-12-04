'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EnergyMonitorService } = require('../src/energyMonitor');

/**
 * Failure Case Demonstration (`npm run test:failure-demo`)
 *
 * Simulates an off-by-one boundary regression (`watts >= maxWatts` instead of `watts > maxWatts`)
 * where an HVAC sensor running safely at its exact 5000W rated capacity falsely fires a
 * CRITICAL_OVERLOAD alert.
 */
test('FAILURE CASE DEMO: catches off-by-one >= overload bug at exact 5000W rated load', () => {
  const buggyMonitor = new EnergyMonitorService({
    sensors: [{ sensorId: 'hvac-main-01', location: 'Floor 1 HVAC', maxWatts: 5000 }],
    simulateBoundaryBug: true
  });

  const result = buggyMonitor.ingestReading({
    sensorId: 'hvac-main-01',
    watts: 5000,
    durationMinutes: 5,
    timestampIso: '2026-12-04T09:00:00.000Z'
  });

  assert.equal(
    result.alert,
    null,
    'Expected no alert at exact 5000W rated capacity, but off-by-one bug fired CRITICAL_OVERLOAD'
  );
});
