'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { computeBackoffDelayMs } = require('../src/jobQueue');
const { createReservationQueueApp } = require('../src/app');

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
        if (err) return reject(err);
        return resolve({ status: res.statusCode || 404, body: null });
      });
    } catch (err) {
      reject(err);
    }
  });
}

describe('Restaurant Reservation System — Async Queue, Retries, DLQ & Idempotency', () => {
  it('returns 202 Accepted with user-visible QUEUED status, charges $60 late fee, and promotes fitting waitlist party', async () => {
    const { app, service } = createReservationQueueApp();

    // Book a 4-top (T2) at 18:30
    const resCreate = await invokeExpress(app, {
      method: 'POST',
      url: '/api/reservations',
      body: {
        guestName: 'Devon Brooks',
        guestEmail: 'devon@example.com',
        partySize: 4,
        date: '2026-12-18',
        timeSlot: '18:30'
      }
    });
    assert.equal(resCreate.status, 201);
    const reservationId = resCreate.body.data.reservationId;

    // Waitlist: Party of 6 (too large for 4-top T2) then Party of 3 (fits 4-top T2!)
    await invokeExpress(app, {
      method: 'POST',
      url: '/api/waitlist',
      body: { guestName: 'Large Group', guestEmail: 'six@example.com', partySize: 6, date: '2026-12-18', timeSlot: '18:30' }
    });
    const wlFit = await invokeExpress(app, {
      method: 'POST',
      url: '/api/waitlist',
      body: { guestName: 'Priya Nair', guestEmail: 'priya@example.com', partySize: 3, date: '2026-12-18', timeSlot: '18:30' }
    });

    // Late cancel 30 minutes before seating -> 202 Accepted immediately while worker runs async
    const cancelRes = await invokeExpress(app, {
      method: 'POST',
      url: `/api/reservations/${reservationId}/cancel`,
      body: { cancelledAtIso: '2026-12-18T18:00:00.000Z' }
    });
    assert.equal(cancelRes.status, 202);
    assert.equal(cancelRes.body.data.reservation.status, 'CANCELLED');
    assert.equal(cancelRes.body.data.reservation.lateFeeCents, 6000);
    assert.equal(cancelRes.body.data.job.status, 'QUEUED');
    assert.ok(cancelRes.body.data.pollUrl.startsWith('/api/jobs/'));

    // Run background worker -> processes $60 charge & promotes Priya's party of 3
    await service.queue.processNextDue();

    // User polls GET /api/jobs/:jobId -> sees COMPLETED receipt & promoted waitlist ID
    const pollRes = await invokeExpress(app, {
      method: 'GET',
      url: cancelRes.body.data.pollUrl
    });
    assert.equal(pollRes.status, 200);
    assert.equal(pollRes.body.data.status, 'COMPLETED');
    assert.equal(pollRes.body.data.result.chargeReceipt.amountCents, 6000);
    assert.equal(pollRes.body.data.result.promotedWaitlistId, wlFit.body.data.waitlistId);
  });

  it('retries transient SMS failure with exponential backoff and preserves payment idempotency (charged strictly once)', async () => {
    let nowMs = 1_700_000_000_000;
    let smsCallCount = 0;

    // Verify exponential backoff formula (jitter=0)
    assert.equal(computeBackoffDelayMs(1, () => 0), 1000);
    assert.equal(computeBackoffDelayMs(2, () => 0), 2000);
    assert.equal(computeBackoffDelayMs(3, () => 0), 4000);

    const { app, service } = createReservationQueueApp({
      now: () => nowMs,
      randomFn: () => 0,
      notificationProvider: async ({ idempotencyKey, guestEmail }) => {
        smsCallCount += 1;
        if (smsCallCount === 1) {
          const err = new Error('SMS Gateway 503 Timeout');
          err.code = 'TRANSIENT_SMS_TIMEOUT';
          err.retryable = true;
          throw err;
        }
        return { dispatchId: `msg-${idempotencyKey}`, receiptTo: guestEmail };
      }
    });

    const created = service.createReservation({
      guestName: 'Noah Patel',
      guestEmail: 'noah@example.com',
      partySize: 2,
      date: '2026-12-19',
      timeSlot: '20:00'
    });
    const cancelled = service.cancelReservation({
      reservationId: created.reservationId,
      cancelledAtIso: '2026-12-19T19:15:00.000Z' // 45m prior -> $30 late fee
    });
    const jobId = cancelled.jobStatus.jobId;

    // Attempt 1: Payment succeeds ($30), SMS fails -> RETRY_SCHEDULED (+1000ms backoff)
    const attempt1 = await service.queue.processNextDue(nowMs);
    assert.equal(attempt1.status, 'RETRY_SCHEDULED');
    assert.equal(attempt1.attempts, 1);
    assert.equal(attempt1.nextRunAtMs, nowMs + 1000);
    assert.equal(service.totalPaymentGatewayCalls, 1);

    // Before backoff elapses, worker does not run job early
    assert.equal(await service.queue.processNextDue(nowMs + 500), null);

    // Advance clock past backoff -> Attempt 2 succeeds WITHOUT double-charging card!
    nowMs += 1000;
    const attempt2 = await service.queue.processNextDue(nowMs);
    assert.equal(attempt2.status, 'COMPLETED');
    assert.equal(attempt2.attempts, 2);
    assert.equal(
      service.totalPaymentGatewayCalls,
      1,
      'Step-level idempotency must prevent double-charging the card on retry'
    );

    const poll = await invokeExpress(app, { method: 'GET', url: `/api/jobs/${jobId}` });
    assert.equal(poll.body.data.status, 'COMPLETED');
  });

  it('routes exhausted retries to Dead-Letter Queue (DLQ), informs user cleanly, and supports operator replay + enqueue deduplication', async () => {
    let nowMs = 1_700_000_000_000;
    let providerDown = true;

    const { app, service } = createReservationQueueApp({
      now: () => nowMs,
      randomFn: () => 0,
      paymentProvider: async ({ idempotencyKey, amountCents }) => {
        if (providerDown) {
          const err = new Error('Payment processor 503 outage');
          err.code = 'PAYMENT_GATEWAY_DOWN';
          err.retryable = true;
          throw err;
        }
        return { chargeId: `chg-${idempotencyKey}`, amountCents, status: 'CAPTURED' };
      }
    });

    const created = service.createReservation({
      guestName: 'Sofia Lin',
      guestEmail: 'sofia@example.com',
      partySize: 2,
      date: '2026-12-20',
      timeSlot: '18:30'
    });
    const { jobStatus } = service.cancelReservation({
      reservationId: created.reservationId,
      cancelledAtIso: '2026-12-20T18:00:00.000Z'
    });

    // Enqueue idempotency check: re-enqueuing same idempotencyKey deduplicates
    const dup = service.queue.enqueue({
      idempotencyKey: `cancel-job:${created.reservationId}`,
      type: 'reservation.cancellation.process',
      payload: {}
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.job.jobId, jobStatus.jobId);

    // Exhaust all 3 attempts across backoff intervals -> DEAD_LETTERED
    await service.queue.processNextDue(nowMs); // attempt 1 -> +1000ms
    nowMs += 1000;
    await service.queue.processNextDue(nowMs); // attempt 2 -> +2000ms
    nowMs += 2000;
    const finalAttempt = await service.queue.processNextDue(nowMs); // attempt 3 -> DLQ
    assert.equal(finalAttempt.status, 'DEAD_LETTERED');

    // User-facing status reassures guest reservation is cancelled while escalated to staff
    const userPoll = await invokeExpress(app, { method: 'GET', url: `/api/jobs/${jobStatus.jobId}` });
    assert.equal(userPoll.body.data.status, 'DEAD_LETTERED');
    assert.ok(userPoll.body.data.userMessage.includes('manual staff review'));

    // Admin inspects DLQ, provider recovers, and admin replays job to completion
    const dlqRes = await invokeExpress(app, { method: 'GET', url: '/api/admin/dlq' });
    assert.equal(dlqRes.body.data.length, 1);

    providerDown = false;
    const replayRes = await invokeExpress(app, {
      method: 'POST',
      url: `/api/admin/dlq/${jobStatus.jobId}/replay`
    });
    assert.equal(replayRes.status, 202);

    const recovered = await service.queue.processNextDue(nowMs);
    assert.equal(recovered.status, 'COMPLETED');
    assert.equal(service.queue.listDlq().length, 0);
  });
});
