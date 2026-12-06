# bKash API Logging — Verification Report

**Date:** 2026-12-06 · **Project:** KAZI SPORTS ARENA · **Integration:** bKash Tokenized Checkout V2 (Non-Beta), spec V1.2
**Scope:** read-only verification of the EXISTING backend logging implementation. No code was modified. No ZIP created (no defect found). Standalone report.

> ⚠️ **Manual sandbox verification is NOT yet performed.** Everything below is verified by code inspection and automated mocked tests only. The owner must run the transaction in §5 before any log file is sent to the bKash team.

**Result: PASS — all 10 verification items confirmed, no defect found, no fix required.**

---

## 1. Verification matrix (items 1–10)

| # | Item | Status | Evidence (file:line) |
| --- | --- | --- | --- |
| 1 | Grant Token API actual backend response logging | ✅ | `src/server/payments/bkash.ts:180` — grant-token endpoint; every response passes through `post()` which calls `logBkash({event:"response", httpStatus, body}, …)` at `bkash.ts:163` |
| 2 | Create Payment API actual backend response logging | ✅ | `bkash.ts:296` (`/tokenized-checkout/payment/create`) → same `post()` chokepoint |
| 3 | Execute Payment API actual backend response logging | ✅ | `bkash.ts:316` (`/tokenized-checkout/payment/execute`) → same chokepoint |
| 4 | Disk logging `logs/bkash-<date>.log` | ✅ | `src/server/payments/bkashLog.ts:149` (`bkash-<YYYY-MM-DD>.log`) + `:153` (`appendFile`); sandbox gateway on by default, `BKASH_LOG=true/false` forces |
| 5 | MongoDB persistence `bkash_api_logs` | ✅ | `src/models/index.ts:389-415` (schema + indexes, `BkashApiLogModel`); `bkashLog.ts:107` `persistBkashApiLog` writes every `response`/`error` event |
| 6 | Sensitive data redaction | ✅ | `bkashLog.ts:20` `SENSITIVE_KEY` regex (password/secret/token/authorization/signature/hash/pin/credential/app-key/payer/wallet/username) → `[REDACTED]` applied before persistence AND before export; requests (which carry credentials) are never persisted to Mongo |
| 7 | Super-Admin-only export `GET /api/admin/bkash-logs` | ✅ | `src/app/api/admin/bkash-logs/route.ts:24` `superAdminGuard(req, false)` — same-origin + staff session + admin rate limit + Super-Admin role; `no-store` |
| 8 | TXT export via `format=txt` | ✅ | `route.ts:41-46` → `Content-Disposition: attachment; filename="bkash-sandbox-transaction-log.txt"`, formatted by `src/server/payments/bkashLogExport.ts` |
| 9 | Filtering correlationId / invoice / paymentId | ✅ | `route.ts:17` `idParam` accepts exactly one of the three (validated `^[\w:.+-]{4,120}$`); unscoped dumps are rejected with HTTP 400 |
| 10 | Correct grouping of the three responses for one transaction | ✅ | `bkashLogExport.ts:7-27` — sections ordered `GRANT TOKEN → CREATE PAYMENT → EXECUTE PAYMENT → OTHER`, matched by API family regex (works with the `/v2/` path prefix); records sorted oldest-first in `route.ts` |

## 2. Code-verification findings (confirmations)

- **Actual backend responses, not frontend/mocks:** all three APIs are logged inside the server-side client (`bkash.ts` `post()`) from the real `fetch` result (`json` parsed from the HTTP response, `res.status`). The frontend never supplies log data; tests mock only the network layer, and test fixtures never enter the log path.
- **id_token / refresh_token never exposed:** grant responses are stored with the `id_token`/`refresh_token` KEYS present but values `[REDACTED]` (asserted in `src/test/bkash-api-log.test.ts` "never persists id_token, refresh_token or credential values", including a raw-value grep across every stored record and the TXT export).
- **Credentials/headers redacted:** `Authorization`, `X-App-Key`, username/password headers, `app_key`/`app_secret` request fields are masked in the disk log; Mongo never stores requests at all. Values of `payerAccount`/`payerReference` (customer wallet) and `signature` — which the spec shows inside Create/Execute responses — are also masked by the same rule.
- **MongoDB records contain the sanitized actual response bodies:** `persistBkashApiLog` stores `body: maskPayload(e.body)` — the parsed JSON of the real HTTP response, fields intact (`paymentID`, `trxID`, `amount`, `currency`, `intent`, `merchantInvoiceNumber`, `transactionStatus`, `expires_in`, `statusCode`, `statusMessage`).
- **Logging failures cannot interrupt payments:** the Mongo write is fire-and-forget, internally caught, warns via `console.warn`; tested explicitly ("a failing log write never breaks the payment flow" — model rejects, `bkashCreate` still succeeds).
- **Export endpoint authorization:** `superAdminGuard` (identical convention to the Super-Admin bookings CSV export). No public/unauthenticated route exists for logs.
- **TXT sections:** exporter emits `1. GRANT TOKEN API RESPONSE`, `2. CREATE PAYMENT API RESPONSE`, `3. EXECUTE PAYMENT API RESPONSE` (+ "OTHER bKash API CALLS" for refresh/query/refund), each with operation, timestamp, HTTP status, result, and pretty-printed sanitized body.
- **Existing behavior unchanged (regression):** payment settlement incl. the previously implemented fix (fully-paid booking → `PAID`, never `PARTIALLY_PAID`), callback handling, 55-minute token refresh margin, reconciliation and refund logic untouched — `payments.test.ts` (12/12, incl. the PAID regression) and `bkash-token.test.ts` (9/9) pass.

## 3. Conformance with the reference specification (PGW Tokenized Payment V2 Non-Beta, V1.2)

Checked against the provided spec PDF (`upload/PGW Tokenized Payment V2(Non-Beta) -- API Specification - V1.2.pdf`):

| API | Spec success response fields | Captured by our logs |
| --- | --- | --- |
| Grant Token | `id_token`, `token_type`, `expires_in`, `refresh_token`; errors `{externalCode, errorMessageEn}` | ✅ all (token values `[REDACTED]`; `expires_in`, statusCode/statusMessage kept) |
| Create Payment | `paymentID`, `bkashURL`, `paymentCreateTime`, `transactionStatus` ("Initiated"), `merchantInvoiceNumber`, `amount`, `currency`, `intent`, `signature` | ✅ all (`signature` masked; `bkashURL` keeps shape, hash/signature params stripped) |
| Execute Payment | `paymentId`, `trxId`, `transactionStatus` ("Completed"), `amount`, `currency`, `intent`, `paymentExecuteTime`, `merchantInvoiceNumber`, `payerReference`, `payerAccount`, `maxRefundableAmount` | ✅ all (`payerReference`/`payerAccount` masked) |

The implementation also tolerates the error contract (`statusCode`/`statusMessage` and `{externalCode, errorMessageEn}`), matching the spec's Sample Error Response shape.

## 4. Tests and checks run (automated only — no real bKash call, no production touch)

- `npx tsc --noEmit` → **clean**.
- Focused suites: `bkash-api-log` (9) + `payments` incl. PAID regression (12) + `bkash-token` (9) + `bkash-log` (12) + `bkash-production-safety` (9) → **5 files, 51/51 passed**.
- Known pre-existing, unrelated flakes (documented previously, not re-run here): `bkash-refund.test.ts` time-of-day `hoursBeforeSlot > 160` assertion; `customers.test.ts` same-timestamp ordering tie.

**Defects found: none. No code changes made → no ZIP created.**

## 5. Manual verification instructions (perform these yourself)

**Step 1 — run one new localhost sandbox transaction**
1. Confirm `.env` holds the SANDBOX gateway (`BKASH_BASE_URL=https://tokenized.sandbox.bka.sh/v2/`) and sandbox credentials. Never production values.
2. `npm run dev` (a fresh/cold process also produces the Grant Token log).
3. Log in as a customer → create a booking → complete one sandbox payment on the bKash page → the callback runs and the backend executes the payment (booking confirms).

**Step 2 — find its correlationId or invoice**
- The invoice is the payment's `merchantInvoiceNumber`, format `KT<booking-code-without-dash><attempt>` — e.g. booking `KT-UNRV7X`, attempt 1 → `KTUNRV7X1`. It appears on the booking/payment record.
- Or from mongosh: `use <your-db>` then `db.bkash_api_logs.find().sort({ts:-1}).limit(3)` — each record shows `correlationId`, `invoice`, `operation`, `ts`.

**Step 3 — verify the three records in MongoDB**
```js
db.bkash_api_logs.find({ invoice: "KTUNRV7X1" }).sort({ ts: 1 })
// expect operations: .../auth/grant-token, .../payment/create, .../payment/execute
// same correlationId on all three; grant body has id_token/refresh_token = "[REDACTED]"
```

**Step 4 — verify the backend disk log**
Open `logs/bkash-<today>.log` in the project root and locate the same transaction: JSON lines with `"event":"request"`, `"event":"response"` for the three APIs (headers/body values already `[REDACTED]` there), plus the `"event":"callback"` line.

**Step 5 — export the TXT log via the Super Admin endpoint**
1. Log in as **Super Admin** in the browser (the endpoint requires that session).
2. Visit `http://localhost:3000/api/admin/bkash-logs?invoice=KTUNRV7X1` → JSON with `count` and the records.
3. Download the handover file: `http://localhost:3000/api/admin/bkash-logs?invoice=KTUNRV7X1&format=txt` → **`bkash-sandbox-transaction-log.txt`** with sections `1. GRANT TOKEN API RESPONSE`, `2. CREATE PAYMENT API RESPONSE`, `3. EXECUTE PAYMENT API RESPONSE`.

**Step 6 — confirm the file is safe to share with bKash**
- Search the file for: your app key, app secret, portal username/password, and any long JWT-looking token strings → none must appear; the token keys show `[REDACTED]`.
- `payerAccount`/`payerReference`/`signature`/`hash` values → `[REDACTED]`.
- Payment IDs, trxID, amounts, statuses, invoices remain readable — exactly what bKash QC needs.
- If any raw secret still appears (it should not), stop and report it instead of sending.

## 6. English translation of the earlier note (previously shown in Chinese)

> **Note:** this file is a full export of this repository's `src/models/index.ts`. If you have made changes to that file locally outside this repository, compare first to avoid overwriting them.

## 7. Confirmation

Read-only verification: no code modified, no migration, no production API call, no production database change, no real provider transaction, no commit/push/deploy. The existing payment-status fix (`PAID` for a fully-paid booking) is confirmed intact via its regression test. **Manual sandbox verification has not been performed and is explicitly not claimed.**
