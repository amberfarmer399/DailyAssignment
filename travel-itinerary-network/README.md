# Browser-to-Server Request Path & CORS Diagnosis — Travel Itinerary Planner (Saved Trips & Itinerary Collaboration)

An end-to-end network investigation and runnable API verification for a **Travel Itinerary Planner** (`https://app.wanderplan.io` → `https://api.wanderplan.io`), tracing how a collaborator's browser request traverses **DNS → TCP/TLS → CORS Preflight (`OPTIONS`) → HTTP API (`POST /api/trips/:tripId/stops`)**, reproducing a real **CORS preflight failure (`403 CORS_HEADER_NOT_ALLOWED`)**, documenting its diagnosis, and verifying the fix.

---

## 1. Browser-to-Server Request Path Diagram

```mermaid
sequenceDiagram
    autonumber
    participant Browser as Browser (https://app.wanderplan.io)
    participant DNS as DNS Resolver (Stub -> Recursive -> Auth NS)
    participant API as Itinerary API (https://api.wanderplan.io:443)

    Note over Browser,DNS: 1. DNS Resolution
    Browser->>DNS: Lookup A/AAAA for api.wanderplan.io
    DNS-->>Browser: 203.0.113.42 (TTL 300s)

    Note over Browser,API: 2. TCP 3-Way Handshake + TLS 1.3 Handshake
    Browser->>API: TCP SYN -> SYN-ACK -> ACK (Port 443)
    Browser->>API: TLS 1.3 ClientHello (SNI: api.wanderplan.io, ALPN: h2)
    API-->>Browser: ServerHello + X.509 Cert + ECDHE Key Share + Finished

    Note over Browser,API: 3. CORS Preflight (Triggered by JSON + Authorization + X-Collaborator-Role)
    Browser->>API: OPTIONS /api/trips/trip-kyoto-2026/stops (Origin, ACR-Method: POST, ACR-Headers)
    alt Misconfigured Server (missing x-collaborator-role)
        API-->>Browser: 403 Forbidden (CORS_HEADER_NOT_ALLOWED)
        Note over Browser: Browser blocks actual POST before sending!
    else Fixed Server (allowlists x-collaborator-role)
        API-->>Browser: 204 No Content (ACAO, ACAM, ACAH, Vary: Origin)
        Note over Browser,API: 4. Actual Collaborative Itinerary Mutation
        Browser->>API: POST /api/trips/trip-kyoto-2026/stops (Bearer JWT + X-Collaborator-Role: editor)
        API-->>Browser: 201 Created (X-Itinerary-Version: 3, Saved Stop JSON)
    end
```

---

## 2. Protocol Breakdown in the Travel Itinerary Context

### 1. DNS (Domain Name System)
- When collaborator Bob clicks **"Add Stop"** on `https://app.wanderplan.io`, the SPA calls `https://api.wanderplan.io/api/trips/trip-kyoto-2026/stops`.
- The browser checks its internal DNS cache, then the OS stub resolver (`/etc/hosts` + OS cache), and on a miss queries a recursive resolver (`Root .` → `.io` TLD → `wanderplan.io` authoritative nameserver) to retrieve an `A` (IPv4) or `AAAA` (IPv6) address cached for the record's TTL.
- *Failure impact*: Misconfigured `CNAME`/`A` records or expired DNS propagation cause `ERR_NAME_NOT_RESOLVED` before any TCP packet leaves the client.

### 2. TCP & TLS (Transport & Encryption)
- **TCP 3-Way Handshake**: The browser opens a reliable byte stream to the resolved IP on port `443` via `SYN` → `SYN-ACK` → `ACK` (1 RTT).
- **TLS 1.3 Handshake**: Before sending the collaborator's `Authorization: Bearer <JWT>` token or private travel dates, the browser sends `ClientHello` with **SNI** (`api.wanderplan.io`) and **ALPN** (`h2`/`http/1.1`). The server returns its CA-signed X.509 certificate and ephemeral ECDHE key share. Once verified, all HTTP headers and itinerary JSON payloads are encrypted in transit (preventing MITM token theft on hotel/airport Wi-Fi).

### 3. HTTP Status Codes (Travel Itinerary Semantics)
| Status | Meaning in WanderPlan Itinerary API |
|---|---|
| `204 No Content` | Successful CORS preflight `OPTIONS` response approving cross-origin collaborative requests (`Access-Control-Max-Age: 600`). |
| `200 OK` | `GET /api/trips/trip-kyoto-2026` returned the saved trip and current `X-Itinerary-Version`. |
| `201 Created` | `POST /api/trips/trip-kyoto-2026/stops` saved a new stop and incremented the itinerary version (`2` → `3`). |
| `400 Bad Request` | Malformed JSON or invalid `day`/`title` payload (`INVALID_STOP_PAYLOAD`). |
| `401 Unauthorized` | Missing or invalid `Authorization: Bearer <token>` header. |
| `403 Forbidden` | Disallowed `Origin`, disallowed preflight header (`CORS_HEADER_NOT_ALLOWED`), or read-only `viewer` collaborator attempting an edit (`FORBIDDEN_COLLABORATOR_ROLE`). |
| `404 Not Found` | Unknown `tripId` (`TRIP_NOT_FOUND`). |
| `409 Conflict` | Optimistic concurrency conflict (`ITINERARY_VERSION_CONFLICT`) when two collaborators save edits against a stale trip version. |

### 4. CORS (Cross-Origin Resource Sharing)
- The web frontend (`https://app.wanderplan.io`) and backend (`https://api.wanderplan.io`) have **different subdomains**, so they are **cross-origin** under the browser's Same-Origin Policy.
- Because `POST /api/trips/trip-kyoto-2026/stops` sends `Content-Type: application/json`, `Authorization`, and custom header `X-Collaborator-Role: editor`, it is **not a simple request**.
- The browser automatically sends a **preflight `OPTIONS`** request first. The server ([`src/corsPolicy.js`](./src/corsPolicy.js)) must explicitly echo the exact allowlisted `Origin` (never `*` when `Access-Control-Allow-Credentials: true`), allow `POST` and `x-collaborator-role`, expose custom response headers (`Access-Control-Expose-Headers: X-Request-Id, X-Itinerary-Version`), and set `Vary: Origin, Access-Control-Request-Method, Access-Control-Request-Headers` to prevent CDN cache poisoning.

---

## 3. Reproduced Network/API Failure & Recorded Diagnosis

### Failure Reproduced: CORS Preflight Rejection on Custom Collaboration Header
- **Trigger**: The frontend added the `X-Collaborator-Role: editor` header to `POST /api/trips/trip-kyoto-2026/stops`, while the API gateway/server CORS configuration (`allowCollaboratorHeader: false`) only listed `authorization, content-type` in `Access-Control-Allow-Headers`.
- **Observed Symptom**:
  - Preflight `OPTIONS` request returns **`403 Forbidden`** with `error.code: "CORS_HEADER_NOT_ALLOWED"`.
  - In browser DevTools, the `POST` never executes and the console reports: *"Request header field x-collaborator-role is not allowed by Access-Control-Allow-Headers in preflight response."*
- **Root Cause & Fix**:
  - **Root Cause**: Mismatch between client `Access-Control-Request-Headers` (`authorization, content-type, x-collaborator-role`) and server `Access-Control-Allow-Headers` (`authorization, content-type`).
  - **Fix**: Add `x-collaborator-role` to `Access-Control-Allow-Headers` in [`src/corsPolicy.js`](./src/corsPolicy.js) (`allowCollaboratorHeader: true`), re-verify `OPTIONS` returns `204 No Content`, and confirm `POST` succeeds with `201 Created`.

### Concrete API Examples (`curl`)
```bash
# 1. Preflight check (reproduces browser OPTIONS request)
curl -i -X OPTIONS http://127.0.0.1:4095/api/trips/trip-kyoto-2026/stops \
  -H "Origin: https://app.wanderplan.io" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: authorization, content-type, x-collaborator-role"

# 2. Collaborative stop creation after preflight succeeds (201 Created)
curl -i -X POST http://127.0.0.1:4095/api/trips/trip-kyoto-2026/stops \
  -H "Origin: https://app.wanderplan.io" \
  -H "Authorization: Bearer demo-jwt-token-bob" \
  -H "Content-Type: application/json" \
  -H "X-Collaborator-Role: editor" \
  -d '{"day":3,"time":"17:30","title":"Kiyomizu-dera Sunset Walk","expectedVersion":2}'
```

---

## 4. Verification Evidence

Executed locally via:
```bash
node travel-itinerary-network/scripts/reproduce-cors-failure.js
node --test travel-itinerary-network/test/network-path.test.js
```

### Verified Output
```text
=== Travel Itinerary Planner: Request Path & CORS Failure Reproduction ===

[1] DNS Lookup: localhost -> ::1 (IPv6) in 14.8ms

[2] Reproducing CORS Preflight Failure against misconfigured API (port 60786):
    HTTP Status: 403 (12.15ms)
    Server Access-Control-Allow-Headers: authorization, content-type
    Error Code: CORS_HEADER_NOT_ALLOWED
    Diagnosis: Preflight rejected: header(s) [x-collaborator-role] not in Access-Control-Allow-Headers.
    Recommended Fix: Add 'x-collaborator-role' to Access-Control-Allow-Headers on the API gateway/server.

[3] Verifying Fixed CORS Policy on API (port 60788):
    Preflight OPTIONS Status: 204 No Content (0.91ms)
    Access-Control-Allow-Origin: https://app.wanderplan.io
    Access-Control-Allow-Headers: authorization, content-type, x-collaborator-role
    Vary: Origin, Access-Control-Request-Method, Access-Control-Request-Headers

[4] Actual POST /api/trips/trip-kyoto-2026/stops after preflight success:
    HTTP Status: 201 Created (1.56ms)
    X-Itinerary-Version: 3
    Saved Stop: {"stopId":"stop-3","day":3,"time":"17:30","title":"Kiyomizu-dera Sunset Walk","addedBy":"bob@wanderplan.io"}

✔ DNS lookup resolves local host cleanly before TCP socket connection (6.73725ms)
✔ Reproduces CORS preflight failure (403) when X-Collaborator-Role header is missing from allowlist (7.522458ms)
✔ Rejects unauthorized browser origin with 403 CORS_ORIGIN_NOT_ALLOWED and Vary: Origin (1.622333ms)
✔ Fixed CORS preflight (204) allows collaborative POST (201) and enforces HTTP status semantics (401/403/409) (2.261625ms)
ℹ tests 4
ℹ suites 0
ℹ pass 4
ℹ fail 0
ℹ duration_ms 75.203792
```
