'use strict';

/**
 * Capped exponential backoff with jitter for client reconnects:
 * delay = min(30_000, 500 * 2^attempt) + jitter(0..250ms)
 */
function computeReconnectDelayMs(attempt, randomFn = Math.random) {
  const safeAttempt = Math.max(0, Number(attempt) || 0);
  const baseDelay = Math.min(30000, 500 * Math.pow(2, safeAttempt));
  const jitter = Math.floor(randomFn() * 250);
  return baseDelay + jitter;
}

function createSeedTrips() {
  return new Map([
    [
      'trip-kyoto-2026',
      {
        tripId: 'trip-kyoto-2026',
        title: 'Kyoto Autumn Cultural Expedition',
        version: 1,
        seq: 1,
        members: new Map([
          ['usr-alice', 'owner'],
          ['usr-bob', 'editor'],
          ['usr-charlie', 'viewer']
        ]),
        stops: [
          {
            stopId: 'stop-1',
            day: 1,
            time: '08:30',
            title: 'Fushimi Inari Taisha Shrine',
            addedBy: 'usr-alice'
          }
        ],
        eventLog: [
          {
            type: 'itinerary.stop.added',
            seq: 1,
            eventId: 'seed-evt-1',
            tripId: 'trip-kyoto-2026',
            version: 1,
            actorId: 'usr-alice',
            stop: {
              stopId: 'stop-1',
              day: 1,
              time: '08:30',
              title: 'Fushimi Inari Taisha Shrine',
              addedBy: 'usr-alice'
            },
            emittedAt: '2026-12-08T04:00:00.000Z'
          }
        ],
        processedEventIds: new Map([['seed-evt-1', { seq: 1, version: 1 }]]),
        activePresence: new Map()
      }
    ]
  ]);
}

class ItineraryRealtimeHub {
  constructor(options = {}) {
    this.trips = options.trips || createSeedTrips();
    this.maxEventLogSize = options.maxEventLogSize || 50;
    this.connections = new Map(); // connId -> { connId, userId, tripId, send }
    this.rooms = new Map(); // tripId -> Set<connId>
  }

  registerConnection({ connId, userId, send }) {
    this.connections.set(connId, { connId, userId, tripId: null, send });
  }

  disconnect(connId) {
    const conn = this.connections.get(connId);
    if (!conn) return;
    if (conn.tripId) {
      const room = this.rooms.get(conn.tripId);
      if (room) {
        room.delete(connId);
      }
      const trip = this.trips.get(conn.tripId);
      if (trip) {
        trip.activePresence.delete(conn.userId);
        this._broadcast(conn.tripId, {
          type: 'presence.updated',
          tripId: conn.tripId,
          activeCollaborators: Array.from(trip.activePresence.values())
        });
      }
    }
    this.connections.delete(connId);
  }

  _sendError(conn, { eventId = null, code, message, currentVersion = undefined }) {
    const payload = { type: 'event.error', eventId, code, message };
    if (currentVersion !== undefined) {
      payload.currentVersion = currentVersion;
    }
    conn.send(payload);
  }

  _broadcast(tripId, payload) {
    const room = this.rooms.get(tripId);
    if (!room) return;
    for (const memberConnId of room) {
      const memberConn = this.connections.get(memberConnId);
      if (memberConn) {
        memberConn.send(payload);
      }
    }
  }

  handleClientMessage(connId, message) {
    const conn = this.connections.get(connId);
    if (!conn) {
      throw new Error(`Unknown connection '${connId}'.`);
    }
    if (!message || typeof message.type !== 'string') {
      return this._sendError(conn, {
        code: 'INVALID_EVENT',
        message: "Event payload must include a string 'type'."
      });
    }

    switch (message.type) {
      case 'trip.join':
        return this._handleTripJoin(conn, message);
      case 'itinerary.stop.add':
        return this._handleStopAdd(conn, message);
      case 'presence.heartbeat':
        return this._handlePresenceHeartbeat(conn, message);
      default:
        return this._sendError(conn, {
          eventId: message.eventId || null,
          code: 'UNSUPPORTED_EVENT_TYPE',
          message: `Unsupported realtime event '${message.type}'.`
        });
    }
  }

  _handleTripJoin(conn, { tripId, lastSeenSeq = 0 }) {
    const trip = this.trips.get(tripId);
    if (!trip) {
      return this._sendError(conn, {
        code: 'TRIP_NOT_FOUND',
        message: `Saved trip '${tripId}' does not exist.`
      });
    }

    const role = trip.members.get(conn.userId);
    if (!role) {
      return this._sendError(conn, {
        code: 'FORBIDDEN_TRIP_ACCESS',
        message: `User '${conn.userId}' is not a member of saved trip '${tripId}'.`
      });
    }

    conn.tripId = tripId;
    if (!this.rooms.has(tripId)) {
      this.rooms.set(tripId, new Set());
    }
    this.rooms.get(tripId).add(conn.connId);

    trip.activePresence.set(conn.userId, {
      userId: conn.userId,
      role,
      activeDay: 1,
      lastSeenAt: new Date().toISOString()
    });

    // Reconnect Catch-Up Logic: DELTA_REPLAY vs. FULL_SNAPSHOT
    const oldestBufferedSeq = trip.eventLog.length > 0 ? trip.eventLog[0].seq : trip.seq;
    const canDeltaReplay =
      typeof lastSeenSeq === 'number' &&
      lastSeenSeq > 0 &&
      lastSeenSeq >= oldestBufferedSeq - 1;

    if (canDeltaReplay) {
      const missedEvents = trip.eventLog.filter((evt) => evt.seq > lastSeenSeq);
      conn.send({
        type: 'trip.sync',
        mode: 'DELTA_REPLAY',
        tripId,
        role,
        currentVersion: trip.version,
        currentSeq: trip.seq,
        missedEvents
      });
    } else {
      conn.send({
        type: 'trip.sync',
        mode: 'FULL_SNAPSHOT',
        tripId,
        role,
        currentVersion: trip.version,
        currentSeq: trip.seq,
        snapshot: {
          tripId: trip.tripId,
          title: trip.title,
          version: trip.version,
          stops: trip.stops.map((s) => ({ ...s }))
        }
      });
    }

    this._broadcast(tripId, {
      type: 'presence.updated',
      tripId,
      activeCollaborators: Array.from(trip.activePresence.values())
    });
  }

  _handleStopAdd(conn, { eventId, tripId, baseVersion, stop }) {
    const trip = this.trips.get(tripId);
    if (!trip) {
      return this._sendError(conn, {
        eventId,
        code: 'TRIP_NOT_FOUND',
        message: `Saved trip '${tripId}' was not found.`
      });
    }

    // 1. Authorization check: only owner or editor may mutate itinerary
    const role = trip.members.get(conn.userId);
    if (!role) {
      return this._sendError(conn, {
        eventId,
        code: 'FORBIDDEN_TRIP_ACCESS',
        message: 'You do not have access to this trip.'
      });
    }
    if (role === 'viewer') {
      return this._sendError(conn, {
        eventId,
        code: 'FORBIDDEN_VIEWER_ONLY',
        message: 'Read-only collaborators (viewer) cannot add itinerary stops.'
      });
    }

    if (!eventId || typeof eventId !== 'string') {
      return this._sendError(conn, {
        code: 'EVENT_ID_REQUIRED',
        message: "Mutation events must include a unique client 'eventId' for deduplication."
      });
    }

    // 2. Duplicate Event Check (at-least-once network retry safety)
    const previousAck = trip.processedEventIds.get(eventId);
    if (previousAck) {
      return conn.send({
        type: 'event.ack',
        eventId,
        status: 'DUPLICATE_IGNORED',
        seq: previousAck.seq,
        version: previousAck.version
      });
    }

    // 3. Stale Event Check (optimistic concurrency control on baseVersion)
    if (typeof baseVersion !== 'number' || baseVersion !== trip.version) {
      return this._sendError(conn, {
        eventId,
        code: 'STALE_VERSION_CONFLICT',
        message: `Stale edit rejected: client baseVersion (${baseVersion}) != current trip version (${trip.version}). Resync before retrying.`,
        currentVersion: trip.version
      });
    }

    if (!stop || !Number.isInteger(stop.day) || stop.day < 1 || !stop.title) {
      return this._sendError(conn, {
        eventId,
        code: 'INVALID_STOP',
        message: "Stop requires integer 'day' (>= 1) and non-empty 'title'."
      });
    }

    // 4. Commit mutation, advance monotonic seq & version, append to bounded event log
    trip.version += 1;
    trip.seq += 1;
    const newStop = {
      stopId: `stop-${trip.stops.length + 1}`,
      day: stop.day,
      time: stop.time || '10:00',
      title: String(stop.title).trim(),
      addedBy: conn.userId
    };
    trip.stops.push(newStop);

    const broadcastEvent = {
      type: 'itinerary.stop.added',
      seq: trip.seq,
      eventId,
      tripId,
      version: trip.version,
      actorId: conn.userId,
      stop: newStop,
      emittedAt: new Date().toISOString()
    };

    trip.eventLog.push(broadcastEvent);
    if (trip.eventLog.length > this.maxEventLogSize) {
      trip.eventLog.shift();
    }
    trip.processedEventIds.set(eventId, { seq: trip.seq, version: trip.version });

    conn.send({
      type: 'event.ack',
      eventId,
      status: 'APPLIED',
      seq: trip.seq,
      version: trip.version
    });
    this._broadcast(tripId, broadcastEvent);
  }

  _handlePresenceHeartbeat(conn, { tripId, activeDay = 1 }) {
    const trip = this.trips.get(tripId);
    if (!trip || !trip.members.has(conn.userId)) {
      return;
    }
    trip.activePresence.set(conn.userId, {
      userId: conn.userId,
      role: trip.members.get(conn.userId),
      activeDay,
      lastSeenAt: new Date().toISOString()
    });
    this._broadcast(tripId, {
      type: 'presence.updated',
      tripId,
      activeCollaborators: Array.from(trip.activePresence.values())
    });
  }
}

module.exports = {
  ItineraryRealtimeHub,
  computeReconnectDelayMs
};
