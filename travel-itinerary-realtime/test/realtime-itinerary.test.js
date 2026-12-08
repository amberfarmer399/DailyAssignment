'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { signToken, verifyToken } = require('../src/authToken');
const { computeAcceptKey, encodeTextFrame, decodeFrame } = require('../src/wsFraming');
const { ItineraryRealtimeHub, computeReconnectDelayMs } = require('../src/realtimeHub');

function createMockClient(hub, connId, userId) {
  const inbox = [];
  hub.registerConnection({
    connId,
    userId,
    send: (msg) => inbox.push(msg)
  });
  return {
    connId,
    userId,
    inbox,
    send: (msg) => hub.handleClientMessage(connId, msg),
    disconnect: () => hub.disconnect(connId)
  };
}

describe('Travel Itinerary Planner — Realtime WebSocket Collaboration Verification', () => {
  it('verifies RFC 6455 WebSocket handshake accept key, frame codec, and signed handshake tokens', () => {
    // Official RFC 6455 Section 1.3 test vector
    assert.equal(
      computeAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='),
      's3pPLMBiTxaQ9kYGzzhZRbK+xOo='
    );

    const frame = encodeTextFrame(JSON.stringify({ type: 'trip.join', tripId: 'trip-kyoto-2026' }));
    const decoded = decodeFrame(frame);
    assert.equal(decoded.opcode, 0x1);
    assert.equal(JSON.parse(decoded.payload).tripId, 'trip-kyoto-2026');

    const token = signToken({ sub: 'usr-bob' });
    assert.equal(verifyToken(token).sub, 'usr-bob');
    assert.throws(() => verifyToken(`${token}tampered`), (err) => err.code === 'UNAUTHORIZED');
  });

  it('enforces room membership and collaborator role authorization on join and mutation events', () => {
    const hub = new ItineraryRealtimeHub();
    const dave = createMockClient(hub, 'c-dave', 'usr-dave'); // Not a member
    const charlie = createMockClient(hub, 'c-charlie', 'usr-charlie'); // Viewer

    // Unrelated traveler blocked from joining trip room
    dave.send({ type: 'trip.join', tripId: 'trip-kyoto-2026' });
    assert.equal(dave.inbox[0].type, 'event.error');
    assert.equal(dave.inbox[0].code, 'FORBIDDEN_TRIP_ACCESS');

    // Viewer can join and sync snapshot, but CANNOT add stops
    charlie.send({ type: 'trip.join', tripId: 'trip-kyoto-2026' });
    assert.equal(charlie.inbox[0].type, 'trip.sync');
    assert.equal(charlie.inbox[0].role, 'viewer');

    charlie.send({
      type: 'itinerary.stop.add',
      eventId: 'evt-charlie-1',
      tripId: 'trip-kyoto-2026',
      baseVersion: 1,
      stop: { day: 2, title: 'Unauthorized Edit' }
    });
    const lastCharlieMsg = charlie.inbox[charlie.inbox.length - 1];
    assert.equal(lastCharlieMsg.type, 'event.error');
    assert.equal(lastCharlieMsg.code, 'FORBIDDEN_VIEWER_ONLY');
  });

  it('broadcasts live itinerary edits, deduplicates duplicate eventIds, and rejects stale baseVersion edits', () => {
    const hub = new ItineraryRealtimeHub();
    const alice = createMockClient(hub, 'c-alice', 'usr-alice'); // Owner
    const bob = createMockClient(hub, 'c-bob', 'usr-bob'); // Editor

    alice.send({ type: 'trip.join', tripId: 'trip-kyoto-2026' });
    bob.send({ type: 'trip.join', tripId: 'trip-kyoto-2026' });

    // 1. Bob adds a stop on baseVersion 1 -> APPLIED + broadcast to Alice & Bob
    bob.send({
      type: 'itinerary.stop.add',
      eventId: 'evt-bob-101',
      tripId: 'trip-kyoto-2026',
      baseVersion: 1,
      stop: { day: 2, time: '14:00', title: 'Arashiyama Bamboo Grove' }
    });

    const bobAck = bob.inbox.find((m) => m.type === 'event.ack' && m.eventId === 'evt-bob-101');
    assert.equal(bobAck.status, 'APPLIED');
    assert.equal(bobAck.version, 2);
    assert.equal(bobAck.seq, 2);

    const aliceBroadcast = alice.inbox.find(
      (m) => m.type === 'itinerary.stop.added' && m.eventId === 'evt-bob-101'
    );
    assert.ok(aliceBroadcast);
    assert.equal(aliceBroadcast.stop.title, 'Arashiyama Bamboo Grove');

    // 2. Duplicate retry of evt-bob-101 -> DUPLICATE_IGNORED, no duplicate stop or broadcast
    const aliceCountBeforeRetry = alice.inbox.length;
    bob.send({
      type: 'itinerary.stop.add',
      eventId: 'evt-bob-101',
      tripId: 'trip-kyoto-2026',
      baseVersion: 1,
      stop: { day: 2, time: '14:00', title: 'Arashiyama Bamboo Grove' }
    });
    const dupAck = bob.inbox[bob.inbox.length - 1];
    assert.equal(dupAck.type, 'event.ack');
    assert.equal(dupAck.status, 'DUPLICATE_IGNORED');
    assert.equal(alice.inbox.length, aliceCountBeforeRetry, 'Must not rebroadcast duplicate event');

    // 3. Stale edit from Alice still using outdated baseVersion: 1 (trip is now v2) -> STALE_VERSION_CONFLICT
    alice.send({
      type: 'itinerary.stop.add',
      eventId: 'evt-alice-stale',
      tripId: 'trip-kyoto-2026',
      baseVersion: 1,
      stop: { day: 2, time: '16:00', title: 'Kinkaku-ji Temple' }
    });
    const staleErr = alice.inbox[alice.inbox.length - 1];
    assert.equal(staleErr.type, 'event.error');
    assert.equal(staleErr.code, 'STALE_VERSION_CONFLICT');
    assert.equal(staleErr.currentVersion, 2);
  });

  it('handles reconnect with exponential backoff, DELTA_REPLAY for missed events, and FULL_SNAPSHOT on buffer overflow', () => {
    // Verify exponential backoff curve (capped at 30s + jitter)
    assert.equal(computeReconnectDelayMs(0, () => 0), 500);
    assert.equal(computeReconnectDelayMs(1, () => 0), 1000);
    assert.equal(computeReconnectDelayMs(2, () => 0), 2000);
    assert.equal(computeReconnectDelayMs(10, () => 0), 30000);

    // Small buffer (maxEventLogSize: 2) to verify BOTH delta replay and snapshot fallback
    const hub = new ItineraryRealtimeHub({ maxEventLogSize: 2 });
    const bob = createMockClient(hub, 'c-bob', 'usr-bob');
    const charlie1 = createMockClient(hub, 'c-charlie-1', 'usr-charlie');

    bob.send({ type: 'trip.join', tripId: 'trip-kyoto-2026' });
    charlie1.send({ type: 'trip.join', tripId: 'trip-kyoto-2026' });

    // Charlie disconnects while at seq 1
    charlie1.disconnect();

    // Bob makes 1 edit while Charlie is offline (seq 2, version 2)
    bob.send({
      type: 'itinerary.stop.add',
      eventId: 'evt-offline-1',
      tripId: 'trip-kyoto-2026',
      baseVersion: 1,
      stop: { day: 2, time: '11:00', title: 'Nishiki Market Tasting' }
    });

    // Charlie reconnects with lastSeenSeq: 1 -> receives DELTA_REPLAY containing only seq 2
    const charlie2 = createMockClient(hub, 'c-charlie-2', 'usr-charlie');
    charlie2.send({ type: 'trip.join', tripId: 'trip-kyoto-2026', lastSeenSeq: 1 });
    assert.equal(charlie2.inbox[0].type, 'trip.sync');
    assert.equal(charlie2.inbox[0].mode, 'DELTA_REPLAY');
    assert.equal(charlie2.inbox[0].missedEvents.length, 1);
    assert.equal(charlie2.inbox[0].missedEvents[0].seq, 2);

    // Charlie disconnects again; Bob makes 3 more edits overflowing the 2-event ring buffer
    charlie2.disconnect();
    bob.send({
      type: 'itinerary.stop.add',
      eventId: 'evt-offline-2',
      tripId: 'trip-kyoto-2026',
      baseVersion: 2,
      stop: { day: 3, time: '09:00', title: 'Kiyomizu-dera Temple' }
    });
    bob.send({
      type: 'itinerary.stop.add',
      eventId: 'evt-offline-3',
      tripId: 'trip-kyoto-2026',
      baseVersion: 3,
      stop: { day: 3, time: '18:00', title: 'Gion Evening Walk' }
    });
    bob.send({
      type: 'itinerary.stop.add',
      eventId: 'evt-offline-4',
      tripId: 'trip-kyoto-2026',
      baseVersion: 4,
      stop: { day: 4, time: '10:00', title: 'Nijo Castle' }
    });

    // Reconnecting with stale lastSeenSeq: 2 falls back cleanly to FULL_SNAPSHOT (all 5 stops)
    const charlie3 = createMockClient(hub, 'c-charlie-3', 'usr-charlie');
    charlie3.send({ type: 'trip.join', tripId: 'trip-kyoto-2026', lastSeenSeq: 2 });
    assert.equal(charlie3.inbox[0].type, 'trip.sync');
    assert.equal(charlie3.inbox[0].mode, 'FULL_SNAPSHOT');
    assert.equal(charlie3.inbox[0].currentVersion, 5);
    assert.equal(charlie3.inbox[0].snapshot.stops.length, 5);
  });
});
