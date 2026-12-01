'use strict';

const MIN_PARTY_SIZE = 1;
const MAX_PARTY_SIZE = 12;
const LARGE_PARTY_DEPOSIT_THRESHOLD = 8;
const FREE_CANCELLATION_WINDOW_MINUTES = 120; // 2 hours prior to seating
const LATE_CANCELLATION_FEE_PER_GUEST_CENTS = 1500; // $15.00 per guest

const ALLOWED_TIME_SLOTS = ['17:00', '18:30', '20:00', '21:30'];

function createDefaultTables() {
  return [
    { tableId: 'T1', label: 'Window Two-Top', capacity: 2 },
    { tableId: 'T2', label: 'Patio Four-Top', capacity: 4 },
    { tableId: 'T3', label: 'Main Dining Four-Top', capacity: 4 },
    { tableId: 'T4', label: 'Booth Six-Top', capacity: 6 },
    { tableId: 'T5', label: 'Private Banquet Table', capacity: 12 }
  ];
}

function createDomainError(code, message, status = 400, details = undefined) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

function parseReservationTimestamp(dateStr, timeSlot) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw createDomainError(
      'INVALID_DATE',
      "Reservation 'date' must use YYYY-MM-DD format.",
      400
    );
  }
  if (!ALLOWED_TIME_SLOTS.includes(timeSlot)) {
    throw createDomainError(
      'INVALID_TIME_SLOT',
      `Unsupported timeSlot '${timeSlot}'. Permitted slots: ${ALLOWED_TIME_SLOTS.join(', ')}.`,
      400
    );
  }
  const timestamp = Date.parse(`${dateStr}T${timeSlot}:00.000Z`);
  if (Number.isNaN(timestamp)) {
    throw createDomainError('INVALID_DATE', `Calendar date '${dateStr}' is invalid.`, 400);
  }
  return timestamp;
}

class ReservationService {
  constructor(options = {}) {
    this.tables = (options.tables || createDefaultTables()).map((t) => ({ ...t }));
    this.reservations = new Map();
    this.sequence = 0;
    // Optional fault-injection toggle used strictly by CI gate verification tests
    this.simulateBrokenRules = Boolean(
      options.simulateBrokenRules || process.env.SIMULATE_BAD_CHANGE === 'true'
    );
  }

  validatePartySize(partySize, depositConfirmed = false) {
    if (!Number.isInteger(partySize) || partySize < MIN_PARTY_SIZE || partySize > MAX_PARTY_SIZE) {
      throw createDomainError(
        'INVALID_PARTY_SIZE',
        `Party size must be an integer between ${MIN_PARTY_SIZE} and ${MAX_PARTY_SIZE}.`,
        400
      );
    }

    if (partySize > LARGE_PARTY_DEPOSIT_THRESHOLD && depositConfirmed !== true) {
      throw createDomainError(
        'LARGE_PARTY_DEPOSIT_REQUIRED',
        `Parties larger than ${LARGE_PARTY_DEPOSIT_THRESHOLD} guests require a confirmed deposit.`,
        400
      );
    }
  }

  getOccupiedTableIds(date, timeSlot) {
    const occupied = new Set();
    for (const reservation of this.reservations.values()) {
      if (
        reservation.status === 'CONFIRMED' &&
        reservation.date === date &&
        reservation.timeSlot === timeSlot
      ) {
        occupied.add(reservation.tableId);
      }
    }
    return occupied;
  }

  checkAvailability({ date, timeSlot, partySize }) {
    parseReservationTimestamp(date, timeSlot);
    if (!Number.isInteger(partySize) || partySize < MIN_PARTY_SIZE || partySize > MAX_PARTY_SIZE) {
      throw createDomainError(
        'INVALID_PARTY_SIZE',
        `Party size must be an integer between ${MIN_PARTY_SIZE} and ${MAX_PARTY_SIZE}.`,
        400
      );
    }

    const occupied = this.getOccupiedTableIds(date, timeSlot);
    const matchingTables = this.tables
      .filter((table) => !occupied.has(table.tableId) && table.capacity >= partySize)
      .sort((a, b) => a.capacity - b.capacity);

    return {
      date,
      timeSlot,
      partySize,
      available: matchingTables.length > 0,
      recommendedTable: matchingTables[0] || null,
      availableTables: matchingTables
    };
  }

  createReservation({ guestName, partySize, date, timeSlot, depositConfirmed = false }) {
    if (typeof guestName !== 'string' || guestName.trim().length < 2) {
      throw createDomainError(
        'INVALID_GUEST_NAME',
        'Guest name must be at least 2 characters long.',
        400
      );
    }

    const scheduledAtMs = parseReservationTimestamp(date, timeSlot);

    if (!this.simulateBrokenRules) {
      this.validatePartySize(partySize, depositConfirmed);
    }

    const availability = this.checkAvailability({
      date,
      timeSlot,
      partySize: this.simulateBrokenRules ? Math.min(Math.max(partySize, 1), MAX_PARTY_SIZE) : partySize
    });

    if (!this.simulateBrokenRules && !availability.available) {
      throw createDomainError(
        'NO_TABLE_AVAILABLE',
        `No tables available for party of ${partySize} on ${date} at ${timeSlot}.`,
        409
      );
    }

    const assignedTable = availability.recommendedTable || this.tables[0];
    this.sequence += 1;
    const reservationId = `res-${this.sequence}`;

    const record = {
      reservationId,
      guestName: guestName.trim(),
      partySize,
      date,
      timeSlot,
      scheduledAtIso: new Date(scheduledAtMs).toISOString(),
      tableId: assignedTable.tableId,
      tableCapacity: assignedTable.capacity,
      depositConfirmed: Boolean(depositConfirmed),
      status: 'CONFIRMED',
      cancellation: null
    };

    this.reservations.set(reservationId, record);
    return { ...record };
  }

  cancelReservation(reservationId, cancelledAtIso = new Date().toISOString()) {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) {
      throw createDomainError(
        'RESERVATION_NOT_FOUND',
        `Reservation '${reservationId}' was not found.`,
        404
      );
    }

    if (reservation.status === 'CANCELLED') {
      throw createDomainError(
        'ALREADY_CANCELLED',
        `Reservation '${reservationId}' has already been cancelled.`,
        409
      );
    }

    const scheduledMs = Date.parse(reservation.scheduledAtIso);
    const cancelledMs = Date.parse(cancelledAtIso);
    if (Number.isNaN(cancelledMs)) {
      throw createDomainError(
        'INVALID_CANCELLATION_TIME',
        'Cancellation timestamp must be a valid ISO-8601 date string.',
        400
      );
    }

    const minutesUntilSeating = Math.floor((scheduledMs - cancelledMs) / 60000);

    if (!this.simulateBrokenRules && minutesUntilSeating < 0) {
      throw createDomainError(
        'NO_SHOW_WINDOW_CLOSED',
        'Cannot cancel a reservation after the scheduled seating time has passed.',
        409
      );
    }

    const isLateCancellation =
      !this.simulateBrokenRules && minutesUntilSeating < FREE_CANCELLATION_WINDOW_MINUTES;

    const feeCents = isLateCancellation
      ? reservation.partySize * LATE_CANCELLATION_FEE_PER_GUEST_CENTS
      : 0;

    reservation.status = 'CANCELLED';
    reservation.cancellation = {
      cancelledAtIso: new Date(cancelledMs).toISOString(),
      minutesBeforeSeating: minutesUntilSeating,
      lateFeeApplied: isLateCancellation,
      feeCents,
      policyApplied: isLateCancellation
        ? `Late cancellation (< ${FREE_CANCELLATION_WINDOW_MINUTES} min): $${LATE_CANCELLATION_FEE_PER_GUEST_CENTS / 100}/guest`
        : `Free cancellation (>= ${FREE_CANCELLATION_WINDOW_MINUTES} min prior)`
    };

    return { ...reservation };
  }

  getReservation(reservationId) {
    const record = this.reservations.get(reservationId);
    return record ? { ...record } : null;
  }
}

module.exports = {
  ReservationService,
  MIN_PARTY_SIZE,
  MAX_PARTY_SIZE,
  LARGE_PARTY_DEPOSIT_THRESHOLD,
  FREE_CANCELLATION_WINDOW_MINUTES,
  LATE_CANCELLATION_FEE_PER_GUEST_CENTS,
  ALLOWED_TIME_SLOTS
};
