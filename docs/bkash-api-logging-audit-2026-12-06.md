# bKash API Logging Audit — Backend Logs for Sandbox Verification

**Date:** 2026-12-06 · **Project:** KAZI SPORTS ARENA · **Integration:** bKash Tokenized Checkout V2 (Non-Beta) · **Standalone report** (does not modify, extend or overwrite any previous ZIP/report).

**Goal:** give the bKash team backend-generated logs containing the ACTUAL API responses of the Grant Token, Create Payment and Execute Payment APIs from one successful sandbox transaction.

> ⚠️ **Manual sandbox verification is NOT yet done.** All results below are from AUTOMATED mocked tests. The owner must perform the transaction described in §13 before the logs can be shared with bKash.

---

## 1. Existing logging implementation and identified gaps (Phase One audit)

**What already existed (inspected, kept unchanged):** `src/server/payments/bkashLog.ts` appends one redacted JSON line per request/response/error/callback to `logs/bkash-<date>.log`, enabled by default for the sandbox gateway (`BKASH_LOG=true` forces on, `false` forces off, live gateway off). Redaction (`maskPayload`) replaces sensitive KEYS (`password`, `secret`, `token`, `authorization`, `signature`, `app_key`, `username`, `payer*`, wallet numbers) with `[REDACTED]` and strips hash/signature/token query parameters from URLs. Every bKash HTTP call passes through the single `post()` chokepoint in `src/server/payments/bkash.ts`, so grant/create/execute/query/refresh/refund traffic was already logged to disk.

**Gaps found:**

| # | Gap | Requirement affected |
| --- | --- | --- |
| 1 | Logs are file-only; no persistent structured MongoDB storage | §4 persistent `bkash_api_logs` |
| 2 | No correlation ID connecting grant → create → execute of one attempt | §4 correlation |
| 3 | No booking reference / invoice / paymentID tagging on log records | §4 fields |
| 4 | No backend-authorized retrieval or export producing `bkash-sandbox-transaction-log.txt` | §6 |
| 5 | File log requires SSH/disk access; no safe in-app way to read it | §6 |

## 2. Root cause of missing/incomplete logs

The file QC log was designed for disk-based debugging only: `logBkash()` was fire-and-forget to the filesystem with no persistence layer, no caller-provided correlation context (the client functions `bkashCreate`/`bkashExecute`/`bkashQuery` had no parameter to carry one), and no read API. Nothing was broken — the capability had simply never been built.

## 3. Files inspected (Phase One)

`src/server/payments/bkash.ts` (client: grant/refresh/create/execute/query/refund, token cache, 55-minute refresh margin) · `src/server/payments/bkashLog.ts` (file QC log, redaction) · `src/server/payments/start.ts` (create call site) · `src/server/payments/settle.ts` (execute/query call sites) · `src/server/payments/reconcile.ts` · `src/server/admin/refunds.ts` (refund API call sites) · `src/app/api/payments/bkash/callback/route.ts` (callback logging) · `src/models/index.ts` (schemas; refund records already store `bkashRequest`/`bkashResponse`) · `src/app/api/admin/bookings/export/route.ts` + `src/server/admin/superGuard.ts` (route auth conventions) · `src/server/db/util.ts`, `src/server/db/connect.ts` · `docs/bkash-integration.md`.

## 4. Files changed

| Status | File | Change |
| --- | --- | --- |
| NEW | `src/server/payments/bkashLogTypes.ts` | Shared `BkashApiLog` record type. |
| NEW | `src/server/payments/bkashLogExport.ts` | `groupBkashLogSections` + `formatBkashLogTxt`: the QC handover text with the three numbered response sections (+ "OTHER bKash API CALLS" for refresh/query/refund). |
| NEW | `src/app/api/admin/bkash-logs/route.ts` | Super-Admin-only GET: JSON list, or `format=txt` → `bkash-sandbox-transaction-log.txt`. Requires exactly one filter: `correlationId`, `invoice` or `paymentId` (no unscoped dumps). |
| MOD | `src/models/index.ts` | New `bkashApiLog` schema → `bkash_api_logs` collection. |
| MOD | `src/server/payments/bkashLog.ts` | `logBkash(event, baseUrl?, ctx?)` now also persists response/error events to MongoDB (fire-and-forget, internally caught, same enable gate) and tags file lines with the ctx fields; `awaitBkashApiLogWrites()` drains pending writes for tests. |
| MOD | `src/server/payments/bkash.ts` | Optional `BkashCallCtx` threaded through `post` → `authed` → `token` → `obtain` → `grantToken`/`refreshToken`; optional ctx params on `bkashCreate`/`bkashExecute`/`bkashQuery`. All existing call signatures remain valid. |
| MOD | `src/server/payments/start.ts` | `bkashCreate(..., { correlationId: payment.id, bookingRef })`. |
| MOD | `src/server/payments/settle.ts` | Builds the same ctx (correlationId = payment id, bookingRef, invoice, paymentId) and passes it to `bkashExecute`/`bkashQuery`. **The previously implemented payment-status fix is untouched — a fully-paid booking still settles to `PAID` (regression test green).** |
| MOD | `docs/bkash-integration.md` | Logging section documents the collection and the export endpoint. |
| NEW | `src/test/bkash-api-log.test.ts` | 9 automated tests. |

## 5. Logging implementation details

- **Chokepoint:** every response (and transport error) from `post()` is passed to `logBkash`. Events `response`/`error` are persisted; `request`/`callback` stay file-only (request bodies carry the credentials).
- **Fire-and-forget, fail-safe:** the Mongo write runs detached, catches internally, warns via `console.warn`; a logging failure can never affect a payment.
- **Same gate as the file log:** sandbox gateway by default; `BKASH_LOG=true/false` forces; `BKASH_LOG_DIR` relocates the file log only.
- **Correlation:** `startBkashPayment` tags create (and any grant triggered during it) with the payment record's UUID; `settlePayment` tags execute/query with the same UUID plus bookingRef/invoice/paymentID. Grant and create therefore carry the same `correlationId` as the execute that completes the transaction.

## 6. MongoDB collection/schema

`bkash_api_logs` (Mongoose creates it automatically on first write — **no migration required**; no existing collection touched):

| Field | Type | Content |
| --- | --- | --- |
| `id` | UUID string | record id |
| `correlationId` | string, indexed | payment attempt UUID (links the three APIs) |
| `operation` | string | API path, e.g. `/v2/tokenized-checkout/payment/create` |
| `provider` | `"BKASH"` | |
| `event` | `"response" \| "error"` | error = transport failure (fetch threw) |
| `ok` | boolean | true = 2xx response |
| `httpStatus` | number? | undefined for transport errors |
| `bookingRef` | string? | booking code |
| `invoice` | string? | merchantInvoiceNumber of the attempt |
| `paymentId` | string? | bKash paymentID (from ctx or response body) |
| `body` | Mixed | **sanitized** response body (`[REDACTED]` on sensitive keys) |
| `message` | string? | transport error text |
| `ts` | ISO string | response timestamp |

Indexes: `(correlationId, ts)`, `invoice`, `paymentId`, `bookingRef`.

## 7. Exact response fields captured per API

- **Grant Token:** operation, timestamp, HTTP status, `statusCode`, `statusMessage`, `expires_in`, response metadata; `id_token`/`refresh_token` **never stored** (`[REDACTED]`).
- **Create Payment:** operation, timestamp, HTTP status, `statusCode`/`statusMessage` (when present), `paymentID`, `amount`, `currency`, `intent`, `merchantInvoiceNumber` (invoice), `transactionStatus`, `paymentCreateTime`; `bkashURL` kept with hash/signature params stripped.
- **Execute Payment:** operation, timestamp, HTTP status, `statusCode`/`statusMessage`, `paymentID`, `trxID`, `amount`, `currency`, `intent`, `merchantInvoiceNumber`, `transactionStatus`, `transactionCreateTime`.
- Success AND failure responses are captured (non-2xx → `ok:false`; fetch errors → `event:"error"` + message).

## 8. Security and redaction

- `maskPayload` redacts keys matching password/secret/token/authorization/signature/hash/pin/credential/app-key/payer/wallet/username **wherever they appear**, before persistence and export; URL-shaped strings lose hash/signature/token query params; long strings are truncated.
- Grant responses keep `expires_in`, `statusCode`, `statusMessage` — never `id_token`/`refresh_token` values. Credentials never appear: Mongo persistence stores responses only, not requests (requests carry app_key/app_secret/basic-auth).
- The export endpoint is behind `superAdminGuard` (same-origin on writes, staff session, admin rate limit, Super-Admin role) — the same convention as the bookings CSV export. No public or unauthenticated route; `Cache-Control: no-store`.
- The ZIP, tests, fixtures and report contain no secrets (automated scan of the staged ZIP: no `.env` values, no credentials).

## 9. Log retrieval / export (summary — full steps in §13)

```bash
# JSON (inspect in browser while logged in as Super Admin, or with the admin session cookie):
http://localhost:3000/api/admin/bkash-logs?invoice=KT<CODE><attempt>
http://localhost:3000/api/admin/bkash-logs?correlationId=<payment-attempt-uuid>
# Text file for the bKash team (browser downloads it):
http://localhost:3000/api/admin/bkash-logs?invoice=KT<CODE><attempt>&format=txt
```

To find the values: the invoice is printed as `KTUNRV7X1`-style on the payment; or from mongosh: `db.bkash_api_logs.find().sort({ts:-1}).limit(3)`.

## 10. Tests added and exact results (AUTOMATED ONLY)

`src/test/bkash-api-log.test.ts` — mocked `fetch` + real MongoDB replica set; **no real bKash call**:

| # | Test | Result |
| --- | --- | --- |
| 1 | Grant Token API response captured (operation, HTTP 200, `expires_in`, `statusCode`, `statusMessage`) | ✅ |
| 2 | Create Payment API response captured (`paymentID`, `amount`, `currency`, `intent`, `invoice`, `transactionStatus`) | ✅ |
| 3 | Execute Payment API response captured (`trxID`, `transactionStatus: Completed`, amount/currency/intent/invoice) | ✅ |
| 4 | Records persisted exactly once per call, tied to bookingRef/invoice/ISO timestamp | ✅ |
| 5 | Failed responses logged: HTTP 500 (`ok:false`, statusCode 5013) and transport error (`event:error`, message) | ✅ |
| 6 | Sensitive values never persisted: `id_token`, `refresh_token`, app key/secret, username/password absent from every stored record (`[REDACTED]` in place) | ✅ |
| 7 | A failing log write (model rejects) does not interrupt the payment flow | ✅ |
| 8 | Grant + Create + Execute of one transaction share the same `correlationId` | ✅ |
| 9 | `bkash-sandbox-transaction-log.txt` export renders the three sections, HTTP status, response JSON, and no secrets | ✅ |

**Suite totals:** `bkash-api-log` 9/9 · focused bKash/payment/refund suites 108 passed / 1 failed (pre-existing flake, below) · full suite **624 passed / 2 failed (626)**.

## 11. TypeScript and ESLint results

- `npx tsc --noEmit`: **clean**.
- `npx eslint` on all 9 changed/new files: **clean**.

## 12. Remaining issues and limitations

- **Manual sandbox verification pending** (§13) — do not send anything to bKash until §13 is completed.
- **Pre-existing, unrelated test flakes (not caused by this task):**
  1. `bkash-refund.test.ts` "the stored calculation explains the amount" — time-of-day flake: asserts `hoursBeforeSlot > 160` for a slot 7 days out; late in the UTC day it measures 159.25 h. Recommend `>= 156` or a fixed clock.
  2. `customers.test.ts` customer-history ordering — same-timestamp CASH/BKASH payment sort tie.
- Grant is logged only when a grant/refresh actually fires (cached tokens skip it — by design; a fresh server process or expired token produces it, as in a cold sandbox run).
- Old entries above the `/v2/` path prefix may vary with the configured base URL; the export and filters match by API family (regex), so this is cosmetic.
- Log volume is unbounded; consider a TTL index on `bkash_api_logs` in a later task if sandbox traffic accumulates.

## 13. Manual sandbox verification instructions (for the owner)

**A. Apply the ZIP** — unzip `kazi-bkash-api-logging-2026-12-06.zip` and copy the enclosed `src/…`, `docs/…` files over the same paths in the repo (structure matches), then restart the dev server. No new dependencies, no migration, no `.env` change (sandbox gateway logging is on by default).

**B. One successful sandbox transaction**

1. Confirm `.env` holds the SANDBOX `BKASH_BASE_URL` (`https://tokenized.sandbox.bka.sh/v2/`) and sandbox credentials (`BKASH_APP_KEY`/`BKASH_APP_SECRET`/`BKASH_USERNAME`/`BKASH_PASSWORD` or the `BKASH_CHECKOUT_URL_*` aliases). Never production values.
2. `npm run dev` (fresh start — a cold process also produces the Grant Token log).
3. Log in as a customer, create a booking, click Pay, complete the 0.01/amount sandbox payment on the bKash sandbox page.
4. The callback runs; the backend executes the payment and the booking confirms.

**C. Retrieve and export the three responses**

1. Stay logged in as **Super Admin** (or use an admin session cookie with curl).
2. Open in the browser: `http://localhost:3000/api/admin/bkash-logs?invoice=KT<YOUR-CODE-NO-DASH><attempt>` — e.g. booking `KT-UNRV7X` attempt 1 → `KTUNRV7X1`. You should see 3+ records (`grant-token`, `payment/create`, `payment/execute`).
3. Download the handover file: same URL with `&format=txt` → **`bkash-sandbox-transaction-log.txt`** with sections `1. GRANT TOKEN API RESPONSE`, `2. CREATE PAYMENT API RESPONSE`, `3. EXECUTE PAYMENT API RESPONSE` — actual sanitized responses, HTTP statuses and timestamps.
4. Cross-check (optional): `logs/bkash-<today>.log` on disk, and mongosh `db.bkash_api_logs.find({invoice:"…"}).sort({ts:1})`.
5. The file is safe to send to the bKash team: tokens/credentials are `[REDACTED]` before persistence.

**D. If the export is empty:** check that the payment was EXECUTED (not just redirected), that the gateway in `.env` is the sandbox, and that `BKASH_LOG` is not set to `false`.

## 14. Confirmation

No production transaction, production API call, production configuration change, database migration or data modification was performed. No commit/push/deploy. All automated tests used mocked HTTP against a local in-memory MongoDB replica set. **Manual sandbox verification has not yet been performed and is explicitly not claimed.**
