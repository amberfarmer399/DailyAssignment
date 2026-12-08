# WebSockets & Realtime Events — Travel Itinerary Planner (Saved Trips & Live Collaboration)

A zero-dependency **RFC 6455 WebSocket & Realtime Collaboration Hub** for a **Travel Itinerary Planner**, enabling live multi-user itinerary editing and collaborator presence on shared trips (`trip-kyoto-2026`) with strict **handshake/room authorization**, **exponential-backoff reconnect catch-up (`DELTA_REPLAY` / `FULL_SNAPSHOT`)**, and **duplicate/stale event protection**.

---

## 1. Realtime Collaboration & Reconnect Flow Diagram

```mermaid
sequenceDiagram
    autonumber
    actor Bob as Editor (usr-bob)
    participant Hub as WebSocket Realtime Hub (/ws)
    actor Charlie as Viewer (usr-charlie)

    Note over Bob,Charlie: 1. Authenticated WebSocket Upgrade (HMAC Bearer Token)
    Bob->>Hub: "GET /ws (Authorization: Bearer <token>, Upgrade: websocket)"
    Hub-->>Bob: "101 Switching Protocols (Sec-WebSocket-Accept)"
    Bob->>Hub: "trip.join { tripId: trip-kyoto-2026, lastSeenSeq: 0 }"
    Hub-->>Bob: "trip.sync { mode: FULL_SNAPSHOT, version: 1, seq: 1 }"

    Note over Bob,Charlie: 2. Live Edit + Duplicate & Stale Event Protection
    Bob->>Hub: "itinerary.stop.add { eventId: evt-101, baseVersion: 1, stop }"
    Hub-->>Bob: "event.ack { eventId: evt-101, status: APPLIED, version: 2, seq: 2 }"
    Hub-->>Charlie: "itinerary.stop.added { seq: 2, version: 2, actorId: usr-bob, stop }"

    Bob->>Hub: "Retry same eventId: evt-101"
    Hub-->>Bob: "event.ack { eventId: evt-101, status: DUPLICATE_IGNORED }"

    Note over Charlie,Hub: 3. Reconnect with Exponential Backoff & Delta Catch-Up
    Charlie--xHub: "Network drop at lastSeenSeq: 1"
    Charlie->>Hub: "Reconnect (500ms * 2^attempt + jitter) -> trip.join { lastSeenSeq: 1 }"
    Hub-->>Charlie: "trip.sync { mode: DELTA_REPLAY, missedEvents: [seq 2] }"
```

---

## 2. Event Schema & Payload Examples

### Client → Server Events
| Event Name | Payload Example | Purpose |
|---|---|---|
| `trip.join` | `{"type":"trip.join","tripId":"trip-kyoto-2026","lastSeenSeq":1}` | Subscribes authenticated collaborator to a trip room and triggers delta or snapshot sync. |
| `itinerary.stop.add` | `{"type":"itinerary.stop.add","eventId":"evt-bob-101","tripId":"trip-kyoto-2026","baseVersion":1,"stop":{"day":2,"time":"14:00","title":"Arashiyama Bamboo Grove"}}` | Appends a new itinerary stop (requires `owner` or `editor` role). |
| `presence.heartbeat` | `{"type":"presence.heartbeat","tripId":"trip-kyoto-2026","activeDay":2}` | Updates which itinerary day the collaborator is currently viewing. |

### Server → Client Events
| Event Name | Payload Example | Purpose |
|---|---|---|
| `trip.sync` | `{"type":"trip.sync","mode":"DELTA_REPLAY","tripId":"trip-kyoto-2026","currentVersion":2,"currentSeq":2,"missedEvents":[...]}` | Reconciles state on initial join or reconnect (`DELTA_REPLAY` or `FULL_SNAPSHOT`). |
| `itinerary.stop.added` | `{"type":"itinerary.stop.added","seq":2,"eventId":"evt-bob-101","version":2,"actorId":"usr-bob","stop":{...}}` | Broadcasts committed itinerary edits to every connected collaborator in the trip room. |
| `presence.updated` | `{"type":"presence.updated","tripId":"trip-kyoto-2026","activeCollaborators":[{"userId":"usr-bob","role":"editor","activeDay":2}]}` | Notifies room members when collaborators join, switch days, or disconnect. |
| `event.ack` | `{"type":"event.ack","eventId":"evt-bob-101","status":"APPLIED","seq":2,"version":2}` | Confirms mutation (`APPLIED`) or idempotent deduplication (`DUPLICATE_IGNORED`). |
| `event.error` | `{"type":"event.error","eventId":"evt-alice-stale","code":"STALE_VERSION_CONFLICT","currentVersion":2}` | Structured authorization or conflict rejection. |

---

## 3. Core Realtime Design Decisions

1. **Authorization (Two-Layer Enforcement)**:
   - **WebSocket Upgrade (`src/wsServer.js`)**: Verifies the signed HMAC-SHA256 token (`Authorization: Bearer <token>` or `?token=...`) via constant-time comparison (`crypto.timingSafeEqual`) + `exp` check *before* responding `101 Switching Protocols`. Invalid tokens are rejected with `HTTP/1.1 401 Unauthorized`.
   - **Room & Role Enforcement (`src/realtimeHub.js`)**: `trip.join` checks membership on `trip.members` (blocking non-member `usr-dave` with `FORBIDDEN_TRIP_ACCESS`). `itinerary.stop.add` checks write permissions (blocking `viewer` `usr-charlie` with `FORBIDDEN_VIEWER_ONLY`, allowing `owner` and `editor`).

2. **Reconnect Behavior (`lastSeenSeq` + Exponential Backoff)**:
   - Clients reconnect using capped exponential backoff with jitter: `delay = min(30_000, 500 * 2^attempt) + jitter(0..250ms)` (`computeReconnectDelayMs`), preventing thundering-herd reconnect storms after a network blip.
   - On reconnect, the client sends `trip.join { tripId, lastSeenSeq }`. If `lastSeenSeq` is within the server's bounded per-trip ring buffer (`eventLog`), the server returns **`DELTA_REPLAY`** with only missed events (`seq > lastSeenSeq`). If the client was offline longer than the buffer window, the server cleanly falls back to **`FULL_SNAPSHOT`**.

3. **Duplicate & Stale Event Handling**:
   - **Duplicate Events (`eventId` Deduplication)**: Every mutation carries a client-generated `eventId`. Retries of an already-applied `eventId` return `event.ack { status: "DUPLICATE_IGNORED" }` without duplicating the itinerary stop or rebroadcasting.
   - **Stale Events (`baseVersion` Optimistic Concurrency)**: Every mutation declares the trip `baseVersion` the client edited against. If another collaborator already incremented `trip.version`, the server rejects the stale edit with `event.error { code: "STALE_VERSION_CONFLICT", currentVersion }` so offline/stale clients must resync before overwriting.

---

## 4. Verification Evidence

Executed locally via:
```bash
node --test travel-itinerary-realtime/test/realtime-itinerary.test.js
```

### Verified Output
```text
▶ Travel Itinerary Planner — Realtime WebSocket Collaboration Verification
  ✔ verifies RFC 6455 WebSocket handshake accept key, frame codec, and signed handshake tokens (2.281583ms)
  ✔ enforces room membership and collaborator role authorization on join and mutation events (6.815208ms)
  ✔ broadcasts live itinerary edits, deduplicates duplicate eventIds, and rejects stale baseVersion edits (0.188375ms)
  ✔ handles reconnect with exponential backoff, DELTA_REPLAY for missed events, and FULL_SNAPSHOT on buffer overflow (0.226583ms)
✔ Travel Itinerary Planner — Realtime WebSocket Collaboration Verification (10.037917ms)
ℹ tests 4 | pass 4 | fail 0
```
