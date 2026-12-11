'use strict';

const { BackgroundJobQueue } = require('./jobQueue');

const FREE_CANCELLATION_MINUTES = 120; // 2 hours
const LATE_FEE_PER_GUEST_CENTS = 1500; // $15/guest
const ALLOWED_SLOTS = ['17:00', '18:30', '20:00', '21:30'];

function createError(code, message, status = 400, retryable = false) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  err.retryable = retryable;
  return err;
}

class RestaurantReservationQueueService {
  constructor(options = {}) {
    this.tables = options.tables || [
      { tableId: 'T1', capacity: 2 },
      { tableId: 'T2', capacity: 4 },
      { tableId: 'T3', capacity: 6 },
      { tableId: 'T4', capacity: 12 }
    ];
    this.reservations = new Map();
    this.waitlist = [];
    this.resSeq = 0;
    this.waitSeq = 0;

    // Step-level idempotency ledgers (prevent double-charging or duplicate SMS on retry)
    this.paymentChargesByKey = new Map();
    this.notificationsByKey = new Map();
    this.totalPaymentGatewayCalls = 0;
    this.totalNotificationGatewayCalls = 0;

    // Injectable downstream behavior for testing retries & DLQ
    this.paymentProvider =
      options.paymentProvider ||
      (async ({ idempotencyKey, amountCents }) => ({
        chargeId: `chg-${idempotencyKey}`,
        amountCents,
        status: 'CAPTURED'
      }));

    this.notificationProvider =
      options.notificationProvider ||
      (async ({ idempotencyKey, guestEmail, promotedParty }) => ({
        dispatchId: `msg-${idempotencyKey}`,
        receiptTo: guestEmail,
        waitlistOfferTo: promotedParty ? promotedParty.guestEmail : null
      }));

    this.queue = options.queue || new BackgroundJobQueue(options);
    this.queue.registerHandler('reservation.cancellation.process', (job) =>
      this._processCancellationJob(job)
    );
  }

  createReservation({ guestName, guestEmail, partySize, date, timeSlot }) {
    if (!guestName || !guestEmail) {
      throw createError('INVALID_GUEST', 'guestName and guestEmail are required.', 400);
    }
    if (!Number.isInteger(partySize) || partySize < 1 || partySize > 12) {
      throw createError('INVALID_PARTY_SIZE', 'partySize must be an integer between 1 and 12.', 400);
    }
    if (!ALLOWED_SLOTS.includes(timeSlot)) {
      throw createError('INVALID_TIME_SLOT', `Allowed time slots: ${ALLOWED_SLOTS.join(', ')}.`, 400);
    }

    const occupied = new Set();
    for (const r of this.reservations.values()) {
      if (r.status === 'CONFIRMED' && r.date === date && r.timeSlot === timeSlot) {
        occupied.add(r.tableId);
      }
    }

    const table = this.tables
      .filter((t) => !occupied.has(t.tableId) && t.capacity >= partySize)
      .sort((a, b) => a.capacity - b.capacity)[0];

    if (!table) {
      throw createError('NO_TABLE_AVAILABLE', 'No fitting table available for that slot.', 409);
    }

    this.resSeq += 1;
    const reservation = {
      reservationId: `res-${this.resSeq}`,
      guestName,
      guestEmail,
      partySize,
      date,
      timeSlot,
      scheduledAtIso: new Date(Date.parse(`${date}T${timeSlot}:00.000Z`)).toISOString(),
      tableId: table.tableId,
      tableCapacity: table.capacity,
      status: 'CONFIRMED',
      lateFeeCents: 0,
      cancellationJobId: null
    };
    this.reservations.set(reservation.reservationId, reservation);
    return { ...reservation };
  }

  joinWaitlist({ guestName, guestEmail, partySize, date, timeSlot }) {
    this.waitSeq += 1;
    const entry = {
      waitlistId: `wl-${this.waitSeq}`,
      guestName,
      guestEmail,
      partySize,
      date,
      timeSlot,
      status: 'WAITING',
      offeredTableId: null
    };
    this.waitlist.push(entry);
    return { ...entry };
  }

  /**
   * Synchronous HTTP handler backing logic:
   * Validates cancellation policy, marks CANCELLED & frees table immediately,
   * enqueues async billing + waitlist promotion job, and returns 202 metadata.
   */
  cancelReservation({ reservationId, cancelledAtIso }) {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) {
      throw createError('RESERVATION_NOT_FOUND', `Reservation '${reservationId}' not found.`, 404);
    }
    if (reservation.status === 'CANCELLED') {
      const existingJob = this.queue.getUserVisibleStatus(reservation.cancellationJobId);
      return {
        alreadyCancelled: true,
        reservation: { ...reservation },
        jobStatus: existingJob
      };
    }

    const minutesBefore = Math.floor(
      (Date.parse(reservation.scheduledAtIso) - Date.parse(cancelledAtIso)) / 60000
    );
    if (minutesBefore < 0) {
      throw createError(
        'NO_SHOW_WINDOW_CLOSED',
        'Cannot cancel after seating time has passed.',
        409
      );
    }

    const lateFeeCents =
      minutesBefore < FREE_CANCELLATION_MINUTES
        ? reservation.partySize * LATE_FEE_PER_GUEST_CENTS
        : 0;

    // 1. Synchronous state transition: release table immediately
    reservation.status = 'CANCELLED';
    reservation.lateFeeCents = lateFeeCents;

    // 2. Enqueue durable async background job with deterministic idempotency key
    const { job } = this.queue.enqueue({
      idempotencyKey: `cancel-job:${reservation.reservationId}`,
      type: 'reservation.cancellation.process',
      maxAttempts: 3,
      payload: {
        reservationId: reservation.reservationId,
        guestEmail: reservation.guestEmail,
        partySize: reservation.partySize,
        date: reservation.date,
        timeSlot: reservation.timeSlot,
        releasedTableId: reservation.tableId,
        releasedTableCapacity: reservation.tableCapacity,
        lateFeeCents
      }
    });

    reservation.cancellationJobId = job.jobId;

    return {
      alreadyCancelled: false,
      reservation: { ...reservation },
      jobStatus: this.queue.getUserVisibleStatus(job.jobId)
    };
  }

  /**
   * Async background worker handler with STEP-LEVEL IDEMPOTENCY:
   * Step 1: Charge late fee (skipped on retry if already captured).
   * Step 2: Promote first fitting waitlist party & send cancellation/waitlist notifications.
   */
  async _processCancellationJob(job) {
    const p = job.payload;

    // Step 1: Idempotent late-fee billing
    let chargeReceipt = null;
    if (p.lateFeeCents > 0) {
      const paymentKey = `cancel-fee:${p.reservationId}`;
      if (this.paymentChargesByKey.has(paymentKey)) {
        chargeReceipt = this.paymentChargesByKey.get(paymentKey);
      } else {
        this.totalPaymentGatewayCalls += 1;
        chargeReceipt = await this.paymentProvider({
          idempotencyKey: paymentKey,
          amountCents: p.lateFeeCents,
          reservationId: p.reservationId
        });
        this.paymentChargesByKey.set(paymentKey, chargeReceipt);
      }
    }

    // Step 2: Find earliest fitting WAITING party (partySize <= releasedTableCapacity)
    let promotedParty = this.waitlist.find(
      (w) => w.status === 'OFFERED' && w.offeredForReservationId === p.reservationId
    );
    if (!promotedParty) {
      const candidate = this.waitlist.find(
        (w) =>
          w.status === 'WAITING' &&
          w.date === p.date &&
          w.timeSlot === p.timeSlot &&
          w.partySize <= p.releasedTableCapacity
      );
      if (candidate) {
        candidate.status = 'OFFERED';
        candidate.offeredTableId = p.releasedTableId;
        candidate.offeredForReservationId = p.reservationId;
        promotedParty = candidate;
      }
    }

    // Step 3: Idempotent cancellation receipt + waitlist SMS/email dispatch
    const notifyKey = `notify:${p.reservationId}`;
    let notificationReceipt;
    if (this.notificationsByKey.has(notifyKey)) {
      notificationReceipt = this.notificationsByKey.get(notifyKey);
    } else {
      this.totalNotificationGatewayCalls += 1;
      notificationReceipt = await this.notificationProvider({
        idempotencyKey: notifyKey,
        guestEmail: p.guestEmail,
        lateFeeCents: p.lateFeeCents,
        promotedParty: promotedParty ? { ...promotedParty } : null
      });
      this.notificationsByKey.set(notifyKey, notificationReceipt);
    }

    return {
      reservationId: p.reservationId,
      chargeReceipt,
      promotedWaitlistId: promotedParty ? promotedParty.waitlistId : null,
      notificationReceipt
    };
  }
}

module.exports = { RestaurantReservationQueueService };
