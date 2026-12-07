# Security Review — Personal Finance Tracker (Expense Categorization & Monthly Budget Alerts)

A context-specific **threat model**, **OWASP security review** (injection, broken access control, sensitive-data exposure, secrets handling), **safe vulnerability-fix demonstration**, and **verified edge case** for a **Personal Finance Tracker** managing categorized expenses and monthly budget alerts.

---

## 1. Threat Model

### Five Core Assets
1. **Personal Expense Ledger** — Merchant names, transaction amounts, dates, categories (including sensitive `healthcare` spending), and free-text notes.
2. **Monthly Budget Caps & Alert Threshold Rules** — Per-user category budgets (e.g., `groceries: $300`) governing `80% WARNING` and `100% CRITICAL` alert triggers.
3. **Authentication Credentials & Session Signing Keys** — Salted password hashes and HMAC session tokens (`SESSION_SIGNING_SECRET`).
4. **Notification / Alert Webhook Secrets & Internal Bank Metadata** — `ALERT_WEBHOOK_SECRET`, internal bank routing identifiers, and audit tokens.
5. **Budget Alert & Security Audit Logs** — Operational records of triggered monthly budget alerts and blocked access attempts.

### Three Primary Threats & Mitigations

| # | Threat | Attack Vector in Personal Finance Tracker | Mitigation Implemented |
|---|---|---|---|
| 1 | **Broken Access Control (BOLA / IDOR)** | Authenticated user `usr-bob` enumerates `GET /api/expenses/exp-alice-1` to view Alice's private dental/healthcare spending, or modifies another user's monthly budget caps. | Every expense lookup enforces `expense.ownerId === req.user.id` ([`src/financeApp.js`](./src/financeApp.js)), rejecting cross-user access with `403 FORBIDDEN_RESOURCE_OWNERSHIP` and recording a `BOLA_ACCESS_DENIED` audit event. List/export/budget routes are strictly scoped to `req.user.id`. |
| 2 | **Injection (SQL, Prototype Pollution, Log Forging & CSV Formula)** | Attacker sends `GET /api/expenses?category=' OR '1'='1`, `PATCH /api/budgets/__proto__`, CRLF sequences in expense notes to forge budget alert logs, or spreadsheet formulas (`=SUM(...)` / `=HYPERLINK(...)`) in merchant names exported to CSV. | Strict `ALLOWED_CATEGORIES` allowlist + forbidden prototype keys (`__proto__`, `constructor`, `prototype`), `$1/$2/$3` parameterized SQL builder (`buildParameterizedExpenseQuery`), `stripLogInjection()` removing `\r\n`, and `sanitizeCsvCell()` prefixing leading `=+-@` with `'` ([`src/securityControls.js`](./src/securityControls.js)). |
| 3 | **Sensitive-Data Exposure & Weak Secrets** | Accidentally serializing `passwordHash`, `rawBankRoutingInternal`, or `internalAuditToken` in JSON responses; users pasting a 16-digit card number into an expense note; or deploying with hardcoded/default secrets committed to Git. | Explicit allowlist DTOs (`toPublicExpense`, `toPublicUser`), `redactSensitiveData()` masking 13–19 digit card numbers (`[REDACTED-CARD-9912]`) and SSNs before storage/alert logging, sanitized 500 error responses, `.env*` ignored in [`.gitignore`](./.gitignore), and `loadSecretsFromEnv()` failing fast in production on missing or weak (`<24` chars) secrets. |

---

## 2. Compact Implementation Note

- **Security Boundary (`src/securityControls.js`)**: Centralizes secret loading (`loadSecretsFromEnv`), constant-time HMAC token verification (`crypto.timingSafeEqual`), input validation (`validateCategory`), parameterized query generation, PII/PAN redaction, CRLF log stripping, CSV formula neutralization, and allowlist DTO projection.
- **Hardened Express Routes (`src/financeApp.js`)**:
  - `GET /api/me` — Returns only `toPublicUser(req.user)` and own `budgets`.
  - `GET /api/expenses` & `GET /api/expenses/:expenseId` — Scoped strictly to `req.user.id` with parameterized category/month validation and `403` BOLA protection.
  - `POST /api/expenses` — Sanitizes merchant/note, redacts embedded PANs before storage and budget-alert logging, categorizes automatically, and evaluates monthly `>= 80%` (`WARNING`) / `>= 100%` (`CRITICAL`) alerts.
  - `PATCH /api/budgets/:category` — Allowlist-validated budget cap updates for the authenticated user only.
  - `GET /api/expenses/export.csv` — Exports only the authenticated user's rows with every cell neutralized by `sanitizeCsvCell()`.

---

## 3. Safe Vulnerability Fix & Edge Case Demonstration

### A. Safely Demonstrated Fix: BOLA / IDOR on `GET /api/expenses/exp-alice-1`
- **Before (`unsafeLookupExpenseById`)**: Looking up by `expenseId` alone returned Alice's `$185.00` `City Dental Clinic` record to Bob.
- **After (`GET /api/expenses/exp-alice-1`)**: Ownership middleware checks `expense.ownerId === req.user.id` and blocks Bob with **`HTTP 403 FORBIDDEN_RESOURCE_OWNERSHIP`**.

### B. Combined Edge Case: Formula Merchant + Embedded 16-Digit Card + CRLF Log Injection
When Alice logs an expense with:
- `merchant`: `"=SUM(1+1) Whole Foods Market"`
- `amountCents`: `26000` (`86.7%` of `$300.00` monthly groceries cap → fires `WARNING` alert)
- `note`: `"Paid with card 4532-8810-4421-9912\r\nFAKE_ADMIN_ALERT=1"`

The tracker **still categorizes** it under `groceries` and fires the `86.7%` monthly budget warning, while simultaneously:
1. Redacting the raw 16-digit PAN to `[REDACTED-CARD-9912]` in both stored data and alert logs.
2. Stripping `\r\n` so `FAKE_ADMIN_ALERT=1` cannot inject a forged log line.
3. Neutralizing the CSV cell to `"'=SUM(1+1) Whole Foods Market"` on `GET /api/expenses/export.csv` so Excel/Sheets treats it as inert text.

---

## 4. Verification Commands & Output

```bash
node finance-security-review/scripts/security-audit-demo.js
node --test finance-security-review/test/security-review.test.js
```

```text
=== Personal Finance Tracker: Security Audit & Fix Demonstration ===

[1] BOLA / IDOR Demonstration (Bob tries to read Alice's healthcare expense exp-alice-1):
    BEFORE (Vulnerable unguarded lookup): LEAKED -> owner=usr-alice, merchant="City Dental Clinic", amount=$185.00
    AFTER  (Hardened ownership check):    BLOCKED -> HTTP 403 (FORBIDDEN_RESOURCE_OWNERSHIP)

[2] Injection Check (SQLi payload in GET /api/expenses?category=...):
    Blocked with HTTP 400 (INVALID_CATEGORY)

[3] Edge Case (Formula merchant + embedded 16-digit card + CRLF in note -> budget alert & CSV export):
    Stored Category: groceries
    Redacted & CRLF-stripped Note: "Paid with card [REDACTED-CARD-9912] FAKE_ADMIN_ALERT=1"
    Monthly Budget Alert: WARNING (86.7%)
    Neutralized CSV Row: "exp-usr-alice-3","2026-12-07","'=SUM(1+1) Whole Foods Market","groceries","26000","Paid with card [REDACTED-CARD-9912] FAKE_ADMIN_ALERT=1"

▶ Personal Finance Tracker — Security Review Verification Suite
  ✔ Broken Access Control (BOLA/IDOR): blocks Bob from reading Alice's expense while allowing Alice
  ✔ Injection Prevention: blocks SQLi category filters, prototype pollution keys, and uses parameterized SQL
  ✔ Sensitive-Data Exposure & Secrets Handling: DTO hides passwordHash/routing and prod rejects weak secrets
  ✔ EDGE CASE: neutralizes CSV formula injection, strips CRLF log injection, and redacts 16-digit PAN in a budget-alert expense
ℹ tests 4 | pass 4 | fail 0
```
