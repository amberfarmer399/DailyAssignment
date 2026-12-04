'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createEnergyApp } = require('../src/app');

function invokeExpress(app, { method, url, body = undefined }) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method.toUpperCase();
    req.url = url;
    req.originalUrl = url;
    req.headers = { 'content-type': 'application/json' };
    req.body = body;
    req.connection = {};
    req.socket = {};
    req.get = (name) => req.headers[name.toLowerCase()];
    req.header = req.get;

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.locals = {};
    res.setHeader = (name, val) => {
      res.headers[name.toLowerCase()] = val;
    };
    res.getHeader = (name) => res.headers[name.toLowerCase()];
    res.removeHeader = (name) => {
      delete res.headers[name.toLowerCase()];
    };
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (payload) => {
      resolve({ status: res.statusCode, body: payload });
      return res;
    };
    res.send = (payload) => {
      resolve({ status: res.statusCode, body: payload });
      return res;
    };
    res.end = (payload) => {
      resolve({ status: res.statusCode, body: payload });
      return res;
    };

    try {
      app.handle(req, res, (err) => {
        if (err) {
          return reject(err);
        }
        return resolve({ status: res.statusCode || 404, body: null });
      });
    } catch (err) {
      reject(err);
    }
  });
}

describe('IoT Energy Dashboard — API Route Integration Test', () => {
  let app;

  beforeEach(() => {
    ({ app } = createEnergyApp());
  });

  /**
   * API INTEGRATION TEST: POST /api/sensors/:sensorId/readings -> GET /api/dashboard/summary
   * Bugs Prevented:
   * - Broken Express parameter extraction (`req.params.sensorId`) or JSON body wiring.
   * - Incorrect HTTP status codes (201 for new telemetry, 200 for idempotent duplicate,
   *   400 for invalid wattage, 404 for unregistered sensor).
   * - State desynchronization between telemetry ingestion and dashboard summary aggregation.
   */
  it('ingests telemetry, fires anomaly alert, deduplicates retries, validates errors, and updates GET /api/dashboard/summary', async () => {
    // 1. Valid normal reading -> 201 Created, no alert
    const normalRes = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sensors/ev-charger-02/readings',
      body: {
        watts: 3600,
        durationMinutes: 30, // 1800 Wh
        timestampIso: '2026-12-04T12:00:00.000Z'
      }
    });
    assert.equal(normalRes.status, 201);
    assert.equal(normalRes.body.data.alert, null);
    assert.equal(normalRes.body.data.totalEnergyWh, 1800);

    // 2. Duplicate retry of same timestamp -> 200 OK, idempotent, no double counting
    const retryRes = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sensors/ev-charger-02/readings',
      body: {
        watts: 3600,
        durationMinutes: 30,
        timestampIso: '2026-12-04T12:00:00.000Z'
      }
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.data.duplicate, true);
    assert.equal(retryRes.body.data.totalEnergyWh, 1800);

    // 3. Overload reading (8000W > 7200W limit) -> 201 Created with CRITICAL_OVERLOAD alert
    const overloadRes = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sensors/ev-charger-02/readings',
      body: {
        watts: 8000,
        durationMinutes: 15, // 2000 Wh -> cumulative 3800 Wh
        timestampIso: '2026-12-04T12:15:00.000Z'
      }
    });
    assert.equal(overloadRes.status, 201);
    assert.equal(overloadRes.body.data.alert.type, 'CRITICAL_OVERLOAD');

    // 4. Error routes: unknown sensor -> 404, negative wattage -> 400
    const missingSensor = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sensors/unknown-99/readings',
      body: { watts: 500, timestampIso: '2026-12-04T12:20:00.000Z' }
    });
    assert.equal(missingSensor.status, 404);
    assert.equal(missingSensor.body.error.code, 'SENSOR_NOT_FOUND');

    const invalidPayload = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sensors/ev-charger-02/readings',
      body: { watts: -20, timestampIso: '2026-12-04T12:20:00.000Z' }
    });
    assert.equal(invalidPayload.status, 400);
    assert.equal(invalidPayload.body.error.code, 'INVALID_READING');

    // 5. Verify aggregated dashboard summary reflects persisted telemetry & alert
    const summaryRes = await invokeExpress(app, {
      method: 'GET',
      url: '/api/dashboard/summary'
    });
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.body.data.fleetTotalEnergyWh, 3800);
    assert.equal(summaryRes.body.data.activeAlertCount, 1);
    const evSensor = summaryRes.body.data.sensors.find((s) => s.sensorId === 'ev-charger-02');
    assert.equal(evSensor.readingCount, 2);
    assert.equal(evSensor.latestWatts, 8000);
  });
});
