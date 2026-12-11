'use strict';

const express = require('express');
const { RestaurantReservationQueueService } = require('./reservationQueueService');

function createReservationQueueApp(options = {}) {
  const service = options.service || new RestaurantReservationQueueService(options);
  const app = express();
  app.use(express.json());

  app.post('/api/reservations', (req, res, next) => {
    try {
      const created = service.createReservation(req.body || {});
      return res.status(201).json({ success: true, data: created });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/waitlist', (req, res, next) => {
    try {
      const entry = service.joinWaitlist(req.body || {});
      return res.status(201).json({ success: true, data: entry });
    } catch (err) {
      return next(err);
    }
  });

  // Returns 202 Accepted immediately while async billing & waitlist promotion execute in background
  app.post('/api/reservations/:reservationId/cancel', (req, res, next) => {
    try {
      const { cancelledAtIso } = req.body || {};
      const outcome = service.cancelReservation({
        reservationId: req.params.reservationId,
        cancelledAtIso
      });
      return res.status(202).json({
        success: true,
        data: {
          reservation: outcome.reservation,
          job: outcome.jobStatus,
          pollUrl: `/api/jobs/${outcome.jobStatus.jobId}`
        }
      });
    } catch (err) {
      return next(err);
    }
  });

  // Status polling endpoint powering what the user sees while the background job runs
  app.get('/api/jobs/:jobId', (req, res) => {
    const status = service.queue.getUserVisibleStatus(req.params.jobId);
    if (!status) {
      return res.status(404).json({
        success: false,
        error: { code: 'JOB_NOT_FOUND', message: `Job '${req.params.jobId}' not found.` }
      });
    }
    return res.status(200).json({ success: true, data: status });
  });

  app.get('/api/admin/dlq', (_req, res) => {
    return res.status(200).json({ success: true, data: service.queue.listDlq() });
  });

  app.post('/api/admin/dlq/:jobId/replay', (req, res) => {
    const replayed = service.queue.replayFromDlq(req.params.jobId);
    if (!replayed) {
      return res.status(404).json({
        success: false,
        error: { code: 'DLQ_JOB_NOT_FOUND', message: 'Job is not in the Dead-Letter Queue.' }
      });
    }
    return res.status(202).json({ success: true, data: replayed });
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

  return { app, service };
}

module.exports = { createReservationQueueApp };
