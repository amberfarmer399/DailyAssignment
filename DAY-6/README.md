# Day 5 — Authentication & Authorization: Travel Itinerary Planner (Saved Trips & Itinerary Collaboration)

A complete **JWT authentication and hierarchical role/ownership authorization** implementation built for a **Travel Itinerary Planner** supporting **saved trips** and **multi-user itinerary collaboration** (`owner`, `editor` collaborator, `viewer` collaborator, and `admin`).

---

## 1. Architecture & JWT Login / Collaboration Flow Diagram

```mermaid
sequenceDiagram
    autonumber
    actor Traveler as Traveler (Alice / Bob / Charlie)
    participant API as Express Auth & Trip API
    participant Crypto as Scrypt + HS256 JWT Engine
    participant Store as Saved Trips & Collaborators Store

    Note over Traveler,Store: 1. Registration & Salted Password Hashing
    Traveler->>API: POST /auth/register { name, email, password }
    API->>Crypto: hashPassword(password) -> scrypt$<16B-salt>$<64B-key>
    Crypto-->>Store: Save user with passwordHash (never plaintext)
    API-->>Traveler: 201 Created { id, name, email, role: "traveler" }

    Note over Traveler,Store: 2. JWT Login Flow with Token Expiry (exp)
    Traveler->>API: POST /auth/login { email, password }
    API->>Store: Lookup user by email
    API->>Crypto: verifyPassword(password, user.passwordHash) via timingSafeEqual
    API->>Crypto: signJwt({ sub, email, role }, expiresIn=900s) using env JWT_SECRET
    API-->>Traveler: 200 OK { accessToken, expiresInSeconds: 900, expiresAt }

    Note over Traveler,Store: 3. Protected Route + Role & Ownership / Collaboration Check
    Traveler->>API: POST /trips/trip-kyoto-2026/itinerary (Authorization: Bearer <JWT>)
    API->>Crypto: authenticateJWT: verify signature & check now < payload.exp
    API->>Store: authorizeTripAccess('edit'): load trip-kyoto-2026
    alt isOwner (ownerId === user.id) OR collaboratorRole === 'editor' OR role === 'admin'
        API->>Store: Append new itinerary activity to trip.itinerary
        API-->>Traveler: 201 Created { addedByRole, item }
    else collaboratorRole === 'viewer' OR unrelated traveler
        API-->>Traveler: 403 Forbidden (FORBIDDEN_EDIT_ACCESS_REQUIRED / FORBIDDEN_TRIP_ACCESS)
    end
```

---

## 2. Core Security Controls Implemented

### A. Salted Password Hashing (`DAY-5/src/auth.js`)
- Passwords are never stored or logged in plaintext.
- `hashPassword(plainPassword)` generates a unique **16-byte cryptographic random salt** (`crypto.randomBytes(16)`) per password and derives a 64-byte key using **scrypt** (`crypto.scryptSync(plainPassword, salt, 64)`), stored as `scrypt$<saltHex>$<derivedKeyHex>`.
- `verifyPassword(plainPassword, storedHash)` re-derives the key with the stored salt and compares buffers using **`crypto.timingSafeEqual`** to prevent timing side-channel attacks.

### B. Token Expiry (`exp`) & Secret Management
- `signJwt()` issues an RFC 7519 `HS256` token containing `sub` (user ID), `email`, `role`, `iat` (issued at), and `exp` (expiration timestamp, defaulting to **900 seconds / 15 minutes** via `JWT_EXPIRES_IN_SECONDS`).
- `verifyJwt()` validates the HMAC-SHA256 signature in constant time and strictly checks `nowSeconds < payload.exp`. Expired tokens are immediately rejected with HTTP `401 Unauthorized` (`code: "TOKEN_EXPIRED"`).
- **Never Commit Secrets**: The signing key is read from `process.env.JWT_SECRET` (documented in [.env.example](file:///Users/prithvisingh/Documents/DailyAssignment/DAY-5/.env.example)), and [.gitignore](file:///Users/prithvisingh/Documents/DailyAssignment/DAY-5/.gitignore) blocks `.env` and `.env.*` files from ever being tracked.

### C. Protected Routes & Role / Ownership Matrix (`authorizeTripAccess`)
Every `/trips/*` endpoint is guarded by `authenticateJWT` followed by `authorizeTripAccess(requiredLevel, findTripById)`:

| Endpoint | Required Level | Trip Owner (`ownerId`) | Collaborator (`editor`) | Collaborator (`viewer`) | Unrelated Traveler | Platform `admin` |
|---|---|---|---|---|---|---|
| `GET /trips` | Authenticated | Lists owned & shared | Lists owned & shared | Lists owned & shared | Lists own only | Lists all trips |
| `GET /trips/:tripId` | `view` | `200 OK` | `200 OK` | `200 OK` | `403 Forbidden` | `200 OK` |
| `POST /trips/:tripId/itinerary` | `edit` | `201 Created` | `201 Created` | `403 Forbidden` | `403 Forbidden` | `201 Created` |
| `POST /trips/:tripId/collaborators` | `owner` | `200 OK` | `403 Forbidden` | `403 Forbidden` | `403 Forbidden` | `200 OK` |
| `DELETE /trips/:tripId` | `owner` | `200 OK` | `403 Forbidden` | `403 Forbidden` | `403 Forbidden` | `200 OK` |

---

## 3. Concrete API Examples

### 1. Login and Receive Short-Lived JWT
```bash
curl -i -X POST http://localhost:3005/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "email": "bob@wanderplan.io",
    "password": "BobExplorer#2026"
  }'
```
**Response (`200 OK`):**
```json
{
  "success": true,
  "message": "Login successful.",
  "data": {
    "tokenType": "Bearer",
    "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    "expiresInSeconds": 900,
    "expiresAt": "2026-11-28T08:15:00.000Z",
    "user": {
      "id": "usr-bob",
      "name": "Bob Rivera",
      "email": "bob@wanderplan.io",
      "role": "traveler"
    }
  }
}
```

### 2. Editor Collaborator Adds an Itinerary Stop (`201 Created`)
Bob is an invited `editor` collaborator on Alice's saved trip (`trip-kyoto-2026`):
```bash
curl -i -X POST http://localhost:3005/trips/trip-kyoto-2026/itinerary \
  -H "Authorization: Bearer <BOB_JWT_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "day": 3,
    "time": "18:00",
    "title": "Gion District Evening Walk",
    "notes": "Meet near Yasaka Shrine."
  }'
```
**Response (`201 Created`):**
```json
{
  "success": true,
  "message": "Itinerary activity added to saved trip.",
  "data": {
    "addedByRole": "editor",
    "item": {
      "itemId": "itin-3",
      "day": 3,
      "time": "18:00",
      "title": "Gion District Evening Walk",
      "notes": "Meet near Yasaka Shrine.",
      "addedBy": "usr-bob"
    }
  }
}
```

### 3. Viewer Collaborator Blocked from Editing Itinerary (`403 Forbidden`)
Charlie is a `viewer` collaborator on `trip-kyoto-2026` — he can view the itinerary (`GET /trips/trip-kyoto-2026` -> `200 OK`), but attempting to add or modify stops is rejected:
```bash
curl -i -X POST http://localhost:3005/trips/trip-kyoto-2026/itinerary \
  -H "Authorization: Bearer <CHARLIE_JWT_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "day": 3,
    "time": "10:00",
    "title": "Kinkaku-ji Golden Pavilion"
  }'
```
**Response (`403 Forbidden`):**
```json
{
  "success": false,
  "error": {
    "code": "FORBIDDEN_EDIT_ACCESS_REQUIRED",
    "message": "Your collaborator role on this trip is read-only (viewer). Editor or owner permission is required to modify the itinerary."
  }
}
```

---

## 4. Short Threat Note (Travel Itinerary Planner Context)

1. **Broken Object-Level Authorization (BOLA / IDOR) on `/trips/:tripId`**:
   - *Threat*: A logged-in traveler guesses or enumerates another traveler's `tripId` (e.g., `/trips/trip-kyoto-2026`) to stalk private travel dates, hotel notes, or hijack collaborator lists.
   - *Mitigation*: Authentication alone is insufficient. `authorizeTripAccess` checks `trip.ownerId === req.user.id` and the `trip.collaborators` ACL on every request, differentiating `view` (`viewer`/`editor`/`owner`), `edit` (`editor`/`owner`), and `owner`-only (`owner`/`admin`) mutations.
2. **JWT Secret Leakage & Forged Role Claims**:
   - *Threat*: If `JWT_SECRET` is committed to Git or weak, an attacker can forge a token with `{ "sub": "usr-alice", "role": "admin" }` and take over every itinerary.
   - *Mitigation*: Secrets are excluded via `.gitignore`, loaded strictly from `process.env.JWT_SECRET` (requiring a high-entropy 256-bit key in production), and algorithm confusion is prevented by pinning `header.alg === 'HS256'`.
3. **Token Replay & Stolen Bearer Tokens**:
   - *Threat*: A leaked access token (via shared public Wi-Fi logs or XSS if stored insecurely) grants indefinite access if tokens do not expire.
   - *Mitigation*: Tokens enforce a short 15-minute TTL (`exp` claim verified on every request), and should be transmitted strictly over HTTPS and stored in `HttpOnly; Secure; SameSite=Strict` cookies or short-lived in-memory client state.
4. **Offline Credential Stuffing & Timing Side-Channels**:
   - *Threat*: Fast hashes (like raw SHA-256) allow attackers to crack leaked password hashes offline, and naive string comparisons leak byte-match timing.
   - *Mitigation*: Passwords use memory-hard salted `scrypt` (`64`-byte derived key + unique `16`-byte random salt) and `crypto.timingSafeEqual` for both password hash and HMAC signature comparisons.

---

## 5. Verification Evidence

Run the automated test suite:
```bash
node DAY-5/test/auth-itinerary.test.js
```

### Verified Console Output
```text
=== DAY 5 Verification Suite: Travel Itinerary Planner Auth & RBAC ===

✔ [PASS 1] Password hashing uses unique cryptographic salt (scrypt) and verifies accurately
✔ [PASS 2] JWT verification rejects expired tokens with 401 TOKEN_EXPIRED
✔ [PASS 3] POST /auth/login verifies password hash and returns signed JWT with 15m expiry
✔ [PASS 4] Protected route blocks missing, expired, and signature-tampered JWTs with 401
✔ [PASS 5] Ownership check prevents unrelated traveler (Dave) from viewing private saved trip (403)
✔ [PASS 6] Collaborator with viewer permission can read itinerary (200) but is blocked from editing (403)
✔ [PASS 7] Collaborator with editor permission can add itinerary stops (201) but cannot manage collaborators (403)
✔ [PASS 8] Trip owner (Alice) can grant collaborator permission (200), enabling shared trip access
✔ [PASS 9] Admin role overrides trip ownership for platform moderation and support (200)

All 9/9 verification checks passed successfully!
```
