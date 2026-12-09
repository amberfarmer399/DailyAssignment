# File Upload & Storage — IoT Energy Dashboard (Sensor Readings & Anomaly Alerts)

A hardened **file upload and separated storage pipeline** tailored for an **IoT Energy Dashboard** where field engineers upload:
1. **`telemetry-csv`**: Offline smart-meter CSV telemetry batch exports (`sensorId,watts,timestampIso`) buffered during cellular outages to backfill readings and detect overload anomalies (`> 5000W`).
2. **`alert-evidence`**: Thermal fault inspection photos (`image/png`, `image/jpeg`) and meter calibration certificates (`application/pdf`) attached to anomaly alert tickets.

---

## 1. Safe Upload & Storage Flow Diagram

```mermaid
flowchart TD
    Client["Field Engineer Client"] -->|"POST /api/sites/:siteId/uploads"| Auth["1. Access Check\n(siteId match + engineer/admin role)"]
    Auth -->|"401 / 403"| Reject["Reject Request"]
    Auth -->|"Authorized"| SizeType["2. Purpose, MIME & Size Check\n(0 < bytes <= 2 MiB)"]
    SizeType -->|"400 / 413 / 415"| Reject
    SizeType -->|"Valid Size & MIME"| Quarantine["3. Stage in Isolated Quarantine\n(storage/quarantine/<uuid>.part, mode 0600)"]
    Quarantine --> Inspect["4. Inspect Content\n(PNG/JPG/PDF magic bytes OR strict CSV schema)"]
    Inspect -->|"Spoofed / Malformed\n(415 / 400)"| Cleanup["5a. Purge Quarantine File\n(finally: zero orphan files)"]
    Inspect -->|"Verified"| Promote["5b. Generate UUID Object Key\n(<siteId>/<purpose>/<YYYY-MM>/<uuid>.<ext>)\nAtomic Rename -> Private Store (mode 0640)"]
    Promote -->|"507 Storage Failure"| Cleanup
    Promote -->|"Success"| Meta["6. Index Metadata + SHA-256 Digest\n(201 Created)"]
    Meta -->|"GET /api/uploads/:fileId"| Download["7. Site Auth + SHA-256 Integrity Check\nHeaders: attachment, nosniff, private, no-store"]
```

---

## 2. Security Controls Implemented

| Control | Implementation | Protection Provided |
|---|---|---|
| **Type & Size Validation** ([`src/fileValidator.js`](./src/fileValidator.js)) | Enforces `0 < size <= 2 MiB` (`400 EMPTY_FILE`, `413 FILE_TOO_LARGE`), purpose-scoped MIME allowlists, **magic-byte verification** (`PNG`, `JPEG`, `PDF`), and strict UTF-8/no-NUL CSV header & numeric row validation (`telemetry-csv`). | Blocks DoS via huge files and stops executables/scripts renamed to `.png` or `.csv`. |
| **Non-User-Controlled Names** | Completely discards user-supplied filenames for storage; writes strictly to `<siteId>/<purpose>/<YYYY-MM>/<randomUUID>.<verifiedExt>`. Original filename is sanitized only for metadata/`Content-Disposition`. | Eliminates path traversal (`../../../etc/cron.d/...`), filename collisions, and double-extension tricks. |
| **Storage Separation** ([`src/uploadStorageService.js`](./src/uploadStorageService.js)) | Two directories outside any webroot: `storage/quarantine/` (`0700`/`0600` staging) and `storage/private-objects/` (`0750`/`0640` verified store). Never exposed via static file hosting. | Prevents direct URL access or server-side execution of unverified uploads. |
| **Access Checks** ([`src/app.js`](./src/app.js)) | Upload requires `engineer`/`admin` role on matching `siteId` (`403 FORBIDDEN_UPLOAD_ROLE` for `viewer`). Download verifies `record.siteId === actor.siteId || admin` (`403 FORBIDDEN_SITE_ACCESS`) and sets `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, `Cache-Control: private, no-store`. | Prevents cross-site BOLA/IDOR leaks and browser MIME-sniffing XSS. |
| **Failure Handling** | `try / finally` deletes staging files on any validation or promotion error (`400`, `415`, `507`), and download re-verifies SHA-256 checksum integrity. | Guarantees zero orphaned quarantine files on failed uploads and detects storage tampering. |

---

## 3. Documented Assumptions

1. **Authenticated Upstream Identity**: In production, `x-user-id`, `x-user-site`, and `x-user-role` are populated by an upstream JWT auth middleware (such as `authenticateJWT` from Task 5) rather than trusted directly from untrusted browser headers.
2. **Object Storage Mapping**: The local separated directories (`storage/quarantine/` and `storage/private-objects/`) mirror a production two-bucket cloud architecture (an unindexed quarantine bucket feeding an AV/content-scanner worker, promoting verified objects to a private S3/GCS bucket accessed via short-lived signed URLs).
3. **Synchronous 2 MiB Limit**: Capping direct API uploads at `2 MiB` keeps telemetry batches and compressed thermal photos fast to scan synchronously; larger firmware bundles or multi-day archives would use presigned direct-to-quarantine uploads with async worker promotion.

---

## 4. Documented Failure Case (Spoofed Executable Disguised as PNG + Path Traversal)

- **Scenario**: A client attempts to upload a shell script (`#!/bin/sh\necho "pwned"\n`) disguised with `originalFilename: "../../thermal-fault.png"` and `mimeType: "image/png"` under `purpose: "alert-evidence"`.
- **Pipeline Behavior**:
  1. The payload is written temporarily to `storage/quarantine/<uuid>.part` (`0600`)—the `../../` traversal in `originalFilename` is never used in any filesystem path.
  2. `inspectFileContent()` checks for the 8-byte PNG magic signature (`89 50 4E 47 0D 0A 1A 0A`), detects the mismatch, and throws **`HTTP 415 SPOOFED_FILE_SIGNATURE`**.
  3. The `finally` block immediately unlinks the quarantined `.part` file, leaving **0 files** in `quarantine/`, **0 files** in `private-objects/`, and **0 metadata records**.
- *(We also verify a `507 STORAGE_PROMOTION_FAILED` rollback case confirming quarantine cleanup even if private storage fails mid-promotion.)*

---

## 5. How We Tested the Result

Executed with Node's built-in test runner against isolated temporary storage directories (`beforeEach`/`afterEach` cleanup):

```bash
node --test iot-energy-file-upload/test/file-upload.test.js
```

### Verified Test Output
```text
▶ IoT Energy Dashboard — Safe File Upload & Storage Verification
  ✔ validates offline telemetry CSV, stores under non-user-controlled UUID key in private store, and serves safe download (32.52775ms)
  ✔ FAILURE CASE: rejects spoofed shell script masquerading as PNG (415) and cleans up quarantine with zero orphan files (2.745917ms)
  ✔ enforces size caps (empty 400 / >2MiB 413) and accepts valid PNG magic bytes for thermal fault evidence (6.954334ms)
  ✔ enforces role and site access checks on both upload and download, and rolls back on storage promotion failure (6.644625ms)
✔ IoT Energy Dashboard — Safe File Upload & Storage Verification (50.120208ms)
ℹ tests 4 | pass 4 | fail 0
```
