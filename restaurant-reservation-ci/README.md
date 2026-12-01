# CI Pipeline — Restaurant Reservation System (Party Size, Availability & Cancellation Rules)

A **GitHub Actions Continuous Integration (CI)** workflow and domain-verified **Restaurant Reservation System** enforcing **party size limits**, **best-fit table availability (anti-double-booking)**, and **time-windowed cancellation policies** automatically on every `push` and `pull_request`.

---

## 1. CI Pipeline Architecture

Workflow file: [`.github/workflows/restaurant-reservation-ci.yml`](../.github/workflows/restaurant-reservation-ci.yml)

```mermaid
flowchart LR
    Trigger["push / pull_request\n(restaurant-reservation-ci/**)"] --> Checkout["actions/checkout@v4\n+ actions/setup-node@v4\n(Node 20 & 22 + npm cache)"]
    Checkout --> Install["npm ci\n(clean lockfile install)"]
    Install --> Lint["npm run lint\n(syntax, strict mode, equality, console guards)"]
    Lint --> Test["npm test\n(party size, availability & cancellation rules)"]
    Test --> GateVerify["Verify CI Gate\n(SIMULATE_BAD_CHANGE=true\nmust exit non-zero)"]
    GateVerify -->|All steps exit 0| Pass["Status Check: PASS\nPR Ready to Merge"]
    Lint -->|Exit 1| Block["Status Check: FAIL\nPR Merge Blocked"]
    Test -->|Exit 1| Block
```

### Restaurant Reservation Domain Rules Under CI Protection
- **Party Size Rules** (`src/reservationService.js`):
  - Only integer party sizes between **1 and 12** guests are accepted (`INVALID_PARTY_SIZE`).
  - Large parties of **9–12 guests** require `depositConfirmed: true` (`LARGE_PARTY_DEPOSIT_REQUIRED`).
- **Availability & Seating Rules**:
  - Validated dining time slots (`17:00`, `18:30`, `20:00`, `21:30`).
  - Assigns the **smallest available fitting table** (`best-fit` seating) and blocks double-booking (`409 NO_TABLE_AVAILABLE`) when all suitable tables for that `date` + `timeSlot` are already `CONFIRMED`.
- **Cancellation Rules**:
  - **Free cancellation** (`$0`) when cancelled `>= 2 hours` (`120 minutes`) prior to seating; immediately releases the table back to available inventory.
  - **Late cancellation** (`< 2 hours` prior) incurs a **`$15.00` per guest** fee (`1500 * partySize` cents).
  - Cancellations after seating time are blocked (`409 NO_SHOW_WINDOW_CLOSED`), and duplicate cancellations are rejected (`409 ALREADY_CANCELLED`).

---

## 2. How the Pipeline Blocks Bad Changes (Failing-Test Scenario)

When a developer opens a Pull Request targeting `master`/`main` (or pushes to a feature branch):
1. GitHub Actions automatically launches `lint-and-test` across **Node 20 and Node 22** using `npm ci` for deterministic dependency installation.
2. **`npm run lint`** checks every JavaScript file for valid syntax (`node --check`), `'use strict';`, strict equality (`===`/`!==`), absence of `var`, trailing whitespace, and disallowed `console.log` calls in `src/`. Any violation exits with code `1`, immediately failing the job.
3. **`npm test`** executes all reservation domain and HTTP API tests.
4. **Failing-Test Scenario (`test/failing-scenario.test.js` / `SIMULATE_BAD_CHANGE=true`)**:
   - Suppose a developer refactors the cancellation logic and accidentally drops the `< 2 hour` late-cancellation fee check (charging `$0` instead of `$60` for a 4-guest table cancelled 30 minutes before seating) or bypasses party-size and double-booking checks.
   - `node --test` catches the assertion mismatch (`0 !== 6000`) and exits with **status code `1`**.
   - GitHub marks the required `Install, Lint & Test` check as **Failed (red X)**. With branch protection enabled (`Require status checks to pass before merging`), GitHub **blocks the Merge button**, preventing double-booked tables or lost late-cancellation revenue from ever reaching production.

---

## 3. Verification Evidence (Passing & Failing Outputs)

### A. Passing CI Run (`npm run lint && npm test`) — Exit Code `0`
```text
$ node restaurant-reservation-ci/scripts/lint.js && node --test restaurant-reservation-ci/test/reservation.test.js
✔ Lint passed: 6 JavaScript file(s) checked with 0 violations.
✔ Party size rules: rejects parties under 1 or over 12 and requires deposit above 8 guests (9.237375ms)
✔ Availability rules: assigns smallest fitting table and prevents double-booking a full time slot (0.126625ms)
✔ Cancellation rules: free cancellation >= 2 hours prior releases table back to availability (0.136292ms)
✔ Cancellation rules: late cancellation (< 2 hours) applies $15/guest fee and past seating is rejected (0.133958ms)
✔ HTTP API routes enforce availability, booking, and cancellation policies end-to-end (2.067334ms)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 137.711542
```

### B. Failing-Test Scenario (`npm run test:fail-demo`) — Exit Code `1` (Blocks Merge)
```text
$ node --test restaurant-reservation-ci/test/failing-scenario.test.js
✖ FAILING CI GATE DEMO: blocks PR that breaks late-cancellation fee and overbooking rules (8.93075ms)
ℹ tests 1
ℹ suites 0
ℹ pass 0
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 57.325042

✖ failing tests:

test at restaurant-reservation-ci/test/failing-scenario.test.js:17:1
✖ FAILING CI GATE DEMO: blocks PR that breaks late-cancellation fee and overbooking rules (8.93075ms)
  AssertionError [ERR_ASSERTION]: Expected $60 (6000 cents) late cancellation fee for 4 guests cancelling 30 min prior

  0 !== 6000
...
EXIT_CODE=1
```

### C. Full Regression Gate Check (`SIMULATE_BAD_CHANGE=true npm test`) — Exit Code `1`
When broken reservation rules are injected into the main suite, **4 of 5 tests fail immediately** (party size validation, double-booking guard, late-cancellation fee policy, and end-to-end HTTP cancellation route) with `BAD_CHANGE_EXIT=1`.

---

## 4. Trade-Off Note

- **Fast, Deterministic Unit + In-Memory API CI vs. Full Database / Browser E2E Suite**:
  - *Choice*: We run `npm ci` + a lightweight zero-plugin static linter + Node's native `node:test` runner against in-memory Express routing across Node 20 and 22, with `concurrency: cancel-in-progress: true` and `fail-fast: true`.
  - *Trade-off*: This gives developers **sub-30-second PR feedback** with zero flaky network/port issues and minimal GitHub Actions runner minutes. The trade-off is that in-memory tests do not catch database-level SQL locking race conditions (e.g., two diners booking the final 4-top simultaneously in PostgreSQL) or third-party payment gateway webhook failures. In production, this fast PR gate should be paired with a slower nightly/pre-release integration job running against a real containerized database.
- **Scoped `paths:` Triggers vs. Full-Repo Triggers**:
  - *Choice*: Triggering only when `restaurant-reservation-ci/**` or the workflow file changes avoids wasting CI minutes when unrelated folders change, at the minor trade-off of requiring explicit updates to the path filter if shared root utilities are introduced later.

---

## 5. Local Commands
```bash
cd restaurant-reservation-ci
npm ci
npm run lint
npm test
npm run test:fail-demo   # Demonstrates failing test (exits with code 1)
```
