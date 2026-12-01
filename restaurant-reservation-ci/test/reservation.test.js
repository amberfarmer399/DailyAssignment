'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ReservationService } = require('../src/reservationService');
const { createReservationApp } = require('../src/app');

function invokeExpress(app, { method, url, body = undefined, query = {} }) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method.toUpperCase();
    req.url = url;
    req.originalUrl = url;
    req.headers = { 'content-type': 'application/json' };
    req.body = body;
    req.query = query;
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

test('Party size rules: rejects parties under 1 or over 12 and requires deposit above 8 guests', () => {
  const service = new ReservationService();

  assert.throws(
    () =>
      service.createReservation({
        guestName: 'Elena Cruz',
        partySize: 0,
        date: '2026-12-12',
        timeSlot: '18:30'
      }),
    (err) => err.code === 'INVALID_PARTY_SIZE' && err.status === 400
  );

  assert.throws(
    () =>
      service.createReservation({
        guestName: 'Elena Cruz',
        partySize: 15,
        date: '2026-12-12',
        timeSlot: '18:30',
        depositConfirmed: true
      }),
    (err) => err.code === 'INVALID_PARTY_SIZE' && err.status === 400
  );

  assert.throws(
    () =>
      service.createReservation({
        guestName: 'Marcus Vance',
        partySize: 10,
        date: '2026-12-12',
        timeSlot: '20:00',
        depositConfirmed: false
      }),
    (err) => err.code === 'LARGE_PARTY_DEPOSIT_REQUIRED' && err.status === 400
  );

  const largeParty = service.createReservation({
    guestName: 'Marcus Vance',
    partySize: 10,
    date: '2026-12-12',
    timeSlot: '20:00',
    depositConfirmed: true
  });
  assert.equal(largeParty.tableId, 'T5');
  assert.equal(largeParty.status, 'CONFIRMED');
});

test('Availability rules: assigns smallest fitting table and prevents double-booking a full time slot', () => {
  const service = new ReservationService({
    tables: [
      { tableId: 'T1', label: 'Two-Top', capacity: 2 },
      { tableId: 'T2', label: 'Four-Top', capacity: 4 }
    ]
  });

  const first = service.createReservation({
    guestName: 'Priya Nair',
    partySize: 4,
    date: '2026-12-14',
    timeSlot: '18:30'
  });
  assert.equal(first.tableId, 'T2');

  const checkAfterBooking = service.checkAvailability({
    date: '2026-12-14',
    timeSlot: '18:30',
    partySize: 4
  });
  assert.equal(checkAfterBooking.available, false);

  assert.throws(
    () =>
      service.createReservation({
        guestName: 'Liam Chen',
        partySize: 4,
        date: '2026-12-14',
        timeSlot: '18:30'
      }),
    (err) => err.code === 'NO_TABLE_AVAILABLE' && err.status === 409
  );
});

test('Cancellation rules: free cancellation >= 2 hours prior releases table back to availability', () => {
  const service = new ReservationService({
    tables: [{ tableId: 'T2', label: 'Patio Four-Top', capacity: 4 }]
  });

  const booking = service.createReservation({
    guestName: 'Noah Patel',
    partySize: 4,
    date: '2026-12-15',
    timeSlot: '20:00'
  });

  // Cancel 3 hours (180 minutes) prior to 20:00 UTC
  const cancelled = service.cancelReservation(booking.reservationId, '2026-12-15T17:00:00.000Z');
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.cancellation.lateFeeApplied, false);
  assert.equal(cancelled.cancellation.feeCents, 0);

  // Table T2 must now be available again for another party
  const rebooked = service.createReservation({
    guestName: 'Sofia Lin',
    partySize: 3,
    date: '2026-12-15',
    timeSlot: '20:00'
  });
  assert.equal(rebooked.tableId, 'T2');
  assert.equal(rebooked.status, 'CONFIRMED');
});

test('Cancellation rules: late cancellation (< 2 hours) applies $15/guest fee and past seating is rejected', () => {
  const service = new ReservationService();

  const booking = service.createReservation({
    guestName: 'Devon Brooks',
    partySize: 4,
    date: '2026-12-16',
    timeSlot: '18:30'
  });

  // Cancel 45 minutes prior (17:45 UTC for 18:30 UTC seating) -> 4 guests * $15 = $60 (6000 cents)
  const lateCancel = service.cancelReservation(booking.reservationId, '2026-12-16T17:45:00.000Z');
  assert.equal(lateCancel.status, 'CANCELLED');
  assert.equal(lateCancel.cancellation.lateFeeApplied, true);
  assert.equal(lateCancel.cancellation.feeCents, 6000);

  // Duplicate cancellation blocked
  assert.throws(
    () => service.cancelReservation(booking.reservationId, '2026-12-16T17:50:00.000Z'),
    (err) => err.code === 'ALREADY_CANCELLED' && err.status === 409
  );

  // Past seating time cancellation blocked
  const missedBooking = service.createReservation({
    guestName: 'Hannah Kim',
    partySize: 2,
    date: '2026-12-16',
    timeSlot: '17:00'
  });
  assert.throws(
    () => service.cancelReservation(missedBooking.reservationId, '2026-12-16T17:15:00.000Z'),
    (err) => err.code === 'NO_SHOW_WINDOW_CLOSED' && err.status === 409
  );
});

test('HTTP API routes enforce availability, booking, and cancellation policies end-to-end', async () => {
  const { app } = createReservationApp();

  const avail = await invokeExpress(app, {
    method: 'GET',
    url: '/availability',
    query: { date: '2026-12-20', timeSlot: '18:30', partySize: '4' }
  });
  assert.equal(avail.status, 200);
  assert.equal(avail.body.data.available, true);

  const created = await invokeExpress(app, {
    method: 'POST',
    url: '/reservations',
    body: {
      guestName: 'Aria Gomez',
      partySize: 4,
      date: '2026-12-20',
      timeSlot: '18:30'
    }
  });
  assert.equal(created.status, 201);
  const resId = created.body.data.reservationId;

  const cancelled = await invokeExpress(app, {
    method: 'POST',
    url: `/reservations/${resId}/cancel`,
    body: { cancelledAtIso: '2026-12-20T18:00:00.000Z' } // 30 minutes prior -> late fee
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.data.cancellation.lateFeeApplied, true);
  assert.equal(cancelled.body.data.cancellation.feeCents, 6000);
});
