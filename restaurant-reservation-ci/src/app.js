'use strict';

const express = require('express');
const { ReservationService } = require('./reservationService');

function createReservationApp(options = {}) {
  const service = options.service || new ReservationService(options);
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => {
    return res.status(200).json({
      success: true,
      service: 'restaurant-reservation-api',
      status: 'healthy'
    });
  });

  app.get('/availability', (req, res, next) => {
    try {
      const date = req.query.date;
      const timeSlot = req.query.timeSlot;
      const partySize = Number(req.query.partySize);
      const result = service.checkAvailability({ date, timeSlot, partySize });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/reservations', (req, res, next) => {
    try {
      const reservation = service.createReservation(req.body || {});
      return res.status(201).json({
        success: true,
        message: 'Reservation confirmed.',
        data: reservation
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/reservations/:reservationId/cancel', (req, res, next) => {
    try {
      const { cancelledAtIso } = req.body || {};
      const cancelled = service.cancelReservation(req.params.reservationId, cancelledAtIso);
      return res.status(200).json({
        success: true,
        message: cancelled.cancellation.lateFeeApplied
          ? 'Reservation cancelled with late cancellation fee applied.'
          : 'Reservation cancelled free of charge.',
        data: cancelled
      });
    } catch (err) {
      return next(err);
    }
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

module.exports = { createReservationApp };
