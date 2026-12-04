'use strict';

const express = require('express');
const { EnergyMonitorService } = require('./energyMonitor');

function createEnergyApp(options = {}) {
  const monitor = options.monitor || new EnergyMonitorService(options);
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => {
    return res.status(200).json({
      success: true,
      service: 'iot-energy-dashboard-api',
      status: 'healthy'
    });
  });

  app.post('/api/sensors/:sensorId/readings', (req, res, next) => {
    try {
      const { watts, durationMinutes, timestampIso } = req.body || {};
      const result = monitor.ingestReading({
        sensorId: req.params.sensorId,
        watts,
        durationMinutes,
        timestampIso
      });

      const statusCode = result.duplicate ? 200 : 201;
      return res.status(statusCode).json({
        success: true,
        message: result.duplicate
          ? 'Duplicate telemetry reading ignored idempotently.'
          : result.alert
            ? `Reading recorded and ${result.alert.type} alert dispatched.`
            : 'Reading recorded.',
        data: result
      });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/dashboard/summary', (_req, res) => {
    return res.status(200).json({
      success: true,
      data: monitor.getDashboardSummary()
    });
  });

  app.use((err, _req, res, _next) => {
    return res.status(err.status || 500).json({
      success: false,
      error: {
        code: err.code || 'INTERNAL_SERVER_ERROR',
        message: err.message
      }
    });
  });

  return { app, monitor };
}

module.exports = { createEnergyApp };
