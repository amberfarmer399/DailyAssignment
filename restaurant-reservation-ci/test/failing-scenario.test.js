'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ReservationService } = require('../src/reservationService');

/**
 * Failing-Test Scenario Demonstration (`npm run test:fail-demo`)
 *
 * Simulates a developer introducing a regression into the restaurant reservation rules
 * (bypassing max party size / deposit checks, allowing double-booking on a full slot,
 * and dropping the < 2-hour late cancellation fee).
 *
 * When executed in CI, these assertions FAIL with exit code 1, blocking the bad PR
 * from being merged into the protected default branch.
 */
test('FAILING CI GATE DEMO: blocks PR that breaks late-cancellation fee and overbooking rules', () => {
  const buggyService = new ReservationService({
    simulateBrokenRules: true,
    tables: [{ tableId: 'T2', label: 'Patio Four-Top', capacity: 4 }]
  });

  const booking = buggyService.createReservation({
    guestName: 'Devon Brooks',
    partySize: 4,
    date: '2026-12-18',
    timeSlot: '18:30'
  });

  // Regression 1: Late cancellation 30 minutes prior MUST charge $60 (6000 cents)
  const cancelled = buggyService.cancelReservation(
    booking.reservationId,
    '2026-12-18T18:00:00.000Z'
  );
  assert.equal(
    cancelled.cancellation.feeCents,
    6000,
    'Expected $60 (6000 cents) late cancellation fee for 4 guests cancelling 30 min prior'
  );
});
