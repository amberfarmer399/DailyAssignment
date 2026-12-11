# Queue & Background Jobs — Restaurant Reservation System (Cancellation Fee Billing & Waitlist Promotion)

An asynchronous **job queue and background worker** for a **Restaurant Reservation System** (`party size`, `table availability`, and `cancellation rules`), decoupling slow/flaky post-cancellation workflows—**late-cancellation fee billing (`< 2 hours` = `$15/guest`)**, **waitlist party-size matching & promotion**, and **SMS/email notifications**—from the synchronous `POST /api/reservations/:id/cancel` HTTP request.

---

## 1. Asynchronous Workflow Diagram

```mermaid
flowchart LR
    Diner["Diner Client"] -->|"POST /api/reservations/:id/cancel"| API["Reservation API\n(Validate <2h rule, mark CANCELLED,\nrelease table immediately)"]
    API -->|"Enqueue idempotently\n(cancel-job:<id>)"| Queue["Job Queue\n(QUEUED -> PROCESSING)"]
    API -->|"202 Accepted\n{ jobId, pollUrl, status: QUEUED }"| Diner
    Queue --> Worker["Background Worker\n1. Idempotent Payment Charge\n2. Match Waitlist (partySize <= cap)\n3. Dispatch SMS/Email Receipt"]
    Worker -->|"Transient Failure\n(attempts < max)"| Backoff["RETRY_SCHEDULED\n(1s -> 2s -> 4s + jitter)"]
    Backoff --> Queue
    Worker -->|"Success"| Done["COMPLETED\n(GET /api/jobs/:jobId)"]
    Worker -->|"Permanent Error or\nRetries Exhausted"| DLQ["Dead-Letter Queue (DLQ)\n(POST /api/admin/dlq/:id/replay)"]
```

---

## 2. Queue Design Specification

### Asynchronous Task & Job Payload (`reservation.cancellation.process`)
```json
{
  "jobId": "job-1",
  "idempotencyKey": "cancel-job:res-1",
  "type": "reservation.cancellation.process",
  "attempts": 0,
  "maxAttempts": 3,
  "payload": {
    "reservationId": "res-1",
    "guestEmail": "devon@example.com",
    "partySize": 4,
    "date": "2026-12-18",
    "timeSlot": "18:30",
    "releasedTableId": "T2",
    "releasedTableCapacity": 4,
    "lateFeeCents": 6000
  }
}
```

### Key Reliability Controls
1. **Retries & Exponential Backoff (`src/jobQueue.js`)**:
   - Retryable errors (e.g., `TRANSIENT_SMS_TIMEOUT`, `PAYMENT_GATEWAY_DOWN`) transition the job to `RETRY_SCHEDULED` with capped exponential backoff + jitter: `delayMs = min(30_000, 1000 * 2^(attempt - 1)) + jitter(0..250ms)` (`1s` → `2s` → `4s`).
2. **Dead-Letter Queue (DLQ) Handling**:
   - Non-retryable errors (`retryable: false`) or jobs exhausting `maxAttempts` move to `deadLetterQueue` (`status: "DEAD_LETTERED"`) with full `attemptHistory` and `lastError`. Staff inspect `GET /api/admin/dlq` and recover via `POST /api/admin/dlq/:jobId/replay`.
3. **Idempotency (Two Layers)**:
   - **Enqueue Idempotency**: Duplicate submissions with `cancel-job:<reservationId>` return the existing job instead of queuing duplicates.
   - **Step-Level Worker Idempotency (`src/reservationQueueService.js`)**: Payment charges are keyed by `cancel-fee:<reservationId>` and notifications by `notify:<reservationId>`. If Attempt 1 charges `$30` successfully and fails on the SMS gateway, Attempt 2 skips charging (`totalPaymentGatewayCalls === 1`) and only dispatches the notification.
4. **What the User Sees While Processing (`202 Accepted` + `GET /api/jobs/:jobId`)**:
   - **Immediately on cancel (`202 Accepted`)**: *"Reservation cancelled and table released. Finalizing your receipt and notifying waitlisted guests..."* (`status: "QUEUED"`).
   - **During backoff retry (`RETRY_SCHEDULED`)**: *"Reservation is cancelled. Experiencing a temporary delay with our notification/billing provider; retrying automatically..."*
   - **On completion (`COMPLETED`)**: *"Cancellation finalized. Receipt delivered and waitlist updated."*
   - **On DLQ escalation (`DEAD_LETTERED`)**: *"Your reservation is cancelled and your table is released. Receipt processing has been escalated for manual staff review."*

---

## 3. Verified Test Output

Run locally via:
```bash
node --test restaurant-reservation-queue/test/reservation-queue.test.js
```

```text
▶ Restaurant Reservation System — Async Queue, Retries, DLQ & Idempotency
  ✔ returns 202 Accepted with user-visible QUEUED status, charges $60 late fee, and promotes fitting waitlist party (26.870375ms)
  ✔ retries transient SMS failure with exponential backoff and preserves payment idempotency (charged strictly once) (2.715542ms)
  ✔ routes exhausted retries to Dead-Letter Queue (DLQ), informs user cleanly, and supports operator replay + enqueue deduplication (0.92975ms)
✔ Restaurant Reservation System — Async Queue, Retries, DLQ & Idempotency (31.445458ms)
ℹ tests 3 | pass 3 | fail 0
```

---

## 4. Trade-Off Note

- **Decoupled Async Queue (`202 Accepted`) vs. Synchronous Cancellation Billing**:
  - *Benefit*: Releasing the table immediately in the database and offloading Stripe billing + SMS/email waitlist blasts to a background worker keeps `POST /cancel` fast and resilient—an SMS gateway outage never prevents a diner from cancelling or blocks the released 4-top from being rebooked.
  - *Trade-off*: Asynchronous at-least-once execution introduces eventual consistency (the guest sees a transient `"QUEUED"`/`"RETRY_SCHEDULED"` state instead of an instant finalized receipt) and requires explicit **step-level idempotency** (`cancel-fee:<id>`, `notify:<id>`) plus **DLQ alerting/replay tooling** to handle failed charges after the table has already been released.
