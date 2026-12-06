# bKash API Logging — Conversation-Wide Consolidated Audit Report

**Date:** 2026-12-06 · **Project:** KAZI SPORTS ARENA · **Integration:** bKash Tokenized Checkout V2 (Non-Beta, spec V1.2)
**Purpose:** one standalone report covering everything done in this conversation — the original task, the follow-up fix delivery, and the final read-only verification — so the whole effort is auditable from a single document.

---

## 1. Objective (as requested)

The bKash team asked: *"Please keep logs on the backend and perform a successful sandbox transaction. The logs must clearly show the actual API responses for the Grant Token API, Create Payment API, and Execute Payment API."*

The work was therefore: audit the existing integration → implement reliable backend logging → test it → deliver a fresh ZIP and reports → and finally verify the finished implementation against the official spec. **Manual sandbox verification remains with the owner and is not claimed.**

## 2. Conversation timeline

| Phase | Request | Outcome |
| --- | --- | --- |
| 1 | Audit the bKash integration, implement missing backend API logging, deliver a new ZIP + audit report | Implemented, tested, delivered (`kazi-bkash-api-logging-2026-12-06.zip`, `bkash-api-logging-audit-2026-12-06.md`) |
| 2 | User's local build failed: `Property 'BkashApiLogModel' does not exist` — local `src/models/index.ts` was the pre-change version | Full updated `src/models/index.ts` delivered as `models-index.ts` (416 lines, `BkashApiLogModel` at line 415); issue resolved on the user's machine |
| 3 | Verify the existing implementation (read-only) against the latest spec PDF; report only, ZIP only if a defect existed | 10/10 items PASS, no defect, **no ZIP created**, verification report delivered |

## 3. Phase 1 — Audit findings (root cause)

The codebase already had a file-based QC log: `src/server/payments/bkashLog.ts` wrote one redacted JSON line per request/response/error/callback to `logs/bkash-<date>.log`, enabled by default for the sandbox gateway (`BKASH_LOG=true/false` overrides). All bKash HTTP traffic passes through a single `post()` chokepoint in `src/server/payments/bkash.ts`, so grant/create/execute/query/refresh/refund traffic was already captured on disk.

**Gaps (root cause of the incomplete logs — capability never built, nothing broken):**

1. File-only logging — no persistent MongoDB storage.
2. No correlation ID linking grant → create → execute of one payment attempt.
3. No booking reference / invoice / paymentID tagging on records.
4. No authorized retrieval or export producing the bKash handover file.
5. No in-app way to read the logs at all (disk access only).

## 4. Phase 1 — Implementation (logging-only; no payment-flow behavior changed)

| Status | File | Change |
| --- | --- | --- |
| NEW | `src/server/payments/bkashLogTypes.ts` | Shared `BkashApiLog` record type. |
| NEW | `src/server/payments/bkashLogExport.ts` | `formatBkashLogTxt` / `groupBkashLogSections`: sections `1. GRANT TOKEN API RESPONSE` → `2. CREATE PAYMENT API RESPONSE` → `3. EXECUTE PAYMENT API RESPONSE` (+ "OTHER bKash API CALLS"), each with operation, timestamp, HTTP status, result, sanitized JSON body. |
| NEW | `src/app/api/admin/bkash-logs/route.ts` | Super-Admin-only GET: JSON, or `&format=txt` → `bkash-sandbox-transaction-log.txt`. Requires exactly one filter (correlationId / invoice / paymentId); unscoped dumps rejected (HTTP 400). |
| MOD | `src/models/index.ts` | New `bkash_api_logs` schema + indexes + `BkashApiLogModel` (collection auto-created by Mongoose — **no migration**). |
| MOD | `src/server/payments/bkashLog.ts` | `logBkash(event, baseUrl?, ctx?)` also persists response/error events to Mongo (fire-and-forget, internally caught, same enable gate); `awaitBkashApiLogWrites()` for tests. |
| MOD | `src/server/payments/bkash.ts` | Optional `BkashCallCtx` threaded through `post → authed → token → obtain → grantToken/refreshToken`; optional ctx params on `bkashCreate/bkashExecute/bkashQuery` (backward-compatible signatures). |
| MOD | `src/server/payments/start.ts` | Tags create (and any grant it triggers) with `{ correlationId: payment.id, bookingRef }`. |
| MOD | `src/server/payments/settle.ts` | Same ctx on execute/query. **The previously implemented payment-status fix preserved: a fully-paid booking settles to `PAID`, never `PARTIALLY_PAID`** (regression test green). |
| MOD | `docs/bkash-integration.md` | Logging section documents the collection and export endpoint. |
| NEW | `src/test/bkash-api-log.test.ts` | 9 automated tests (mocked `fetch`, real local Mongo replica set; no network, no real provider calls). |

**Record shape (`bkash_api_logs`):** `id`, `correlationId` (indexed), `operation`, `provider:"BKASH"`, `event` (response|error), `ok` (2xx flag), `httpStatus`, `bookingRef`, `invoice`, `paymentId`, `body` (sanitized actual response), `message` (transport error text), `ts`. Indexes: `(correlationId, ts)`, `invoice`, `paymentId`, `bookingRef`.

**Captured response fields:** Grant Token — `expires_in`, `statusCode`, `statusMessage` (token values `[REDACTED]`); Create — `paymentID`, `amount`, `currency`, `intent`, `merchantInvoiceNumber`, `transactionStatus`, `paymentCreateTime`, `bkashURL` (hash/signature params stripped); Execute — `paymentID`, `trxID`, `amount`, `currency`, `intent`, `merchantInvoiceNumber`, `transactionStatus`, `paymentExecuteTime`. Both success and failure responses are logged (non-2xx → `ok:false`; fetch errors → `event:"error"`).

## 5. Conformance with the reference specification (spec V1.2 PDF)

Verified in Phase 3 against `upload/PGW Tokenized Payment V2(Non-Beta) -- API Specification - V1.2.pdf`: the Grant Token (`id_token`, `token_type`, `expires_in`, `refresh_token`), Create Payment (`paymentID`, `bkashURL`, `paymentCreateTime`, `transactionStatus:"Initiated"`, `merchantInvoiceNumber`, `signature`) and Execute Payment (`trxId`, `transactionStatus:"Completed"`, `payerReference`, `payerAccount`, `maxRefundableAmount`) response fields are all captured, with spec-issued sensitive fields (`signature`, `payerAccount`, `payerReference`) masked and both the `statusCode/statusMessage` and `{externalCode, errorMessageEn}` error contracts tolerated.

## 6. Security and redaction measures

- `maskPayload` redacts sensitive KEYS (`password`, `secret`, `token`, `authorization`, `signature`, `hash`, `pin`, `credential`, `app-key`, `payer`, `wallet`, `username`) **wherever they appear**, before persistence and before export; URL-shaped strings lose hash/signature/token query parameters; long strings truncated.
- Grant responses keep `expires_in`/`statusCode`/`statusMessage` — **never** `id_token`/`refresh_token` values.
- MongoDB persistence stores **responses only** — request bodies (which carry `app_key`/`app_secret`/basic-auth headers) are never persisted.
- Export endpoint behind `superAdminGuard` (same-origin on writes, staff session, admin rate limit, Super-Admin role) — the same convention as the bookings CSV export; `Cache-Control: no-store`; no public or unauthenticated log route.
- Deliverable ZIPs/reports/tests contain no secrets (automated scan: no `.env` values, no credentials).

## 7. Testing record (all automated runs in this conversation)

| Check | Result |
| --- | --- |
| `npx tsc --noEmit` | **Clean** (both implementation and verification phases) |
| `npx eslint` on all 9 changed/new files | **Clean** |
| New suite `bkash-api-log.test.ts` | **9/9** — grant/create/execute captured; fields persisted; HTTP-500 and transport failures logged; secrets never persisted (`[REDACTED]` verified against raw values across every record and the TXT export); failing log write never breaks the payment; grant+create+execute share one correlationId; TXT export renders the three sections without secrets |
| Focused regression (implementation phase): `payments` (incl. PAID regression), `bkash-token`, `bkash-log`, `bkash-production-safety`, `payment-hold-restore`, `refund-policy`, `bkash-refund`, `bkash-api-log` | 108 passed / 1 failed (pre-existing flake, §10) |
| Full suite (implementation phase) | **624 passed / 2 failed (626)** — both failures are pre-existing, time-dependent flakes (§10) |
| Focused verification (Phase 3): `bkash-api-log`, `payments`, `bkash-token`, `bkash-log`, `bkash-production-safety` | **5 files, 51/51 passed** |

No real bKash provider call and no production database was touched in any run.

## 8. Delivery record (all files in this conversation)

| File | What it is |
| --- | --- |
| `download/kazi-bkash-api-logging-2026-12-06.zip` | Fresh standalone ZIP: 11 complete changed/new files + `CHANGES.md`, secret-scanned, no `.env`, no build output, no unrelated files |
| `download/bkash-api-logging-audit-2026-12-06.md` | Phase-1 standalone audit report (gaps, implementation, schema, security, tests, manual steps) |
| `download/models-index.ts` | Full updated `src/models/index.ts` (416 lines) delivered when the user's local copy lacked `BkashApiLogModel`; rename to `index.ts` and replace |
| `download/bkash-api-logging-verification-2026-12-06.md` | Phase-3 standalone verification report (10-item matrix, spec conformance, manual steps) |
| `download/bkash-api-logging-conversation-audit-2026-12-06.md` | This consolidated report |

## 9. Incident during delivery: local `src/models/index.ts` mismatch

**Symptom (user's machine):** `Error: Property 'BkashApiLogModel' does not exist on type 'typeof import(".../src/models/index")'`.

**Cause:** the local `src/models/index.ts` was still the pre-change version — the new model block had not been applied.

**Fix:** the complete updated file was exported as `models-index.ts` (with the note, originally written in Chinese, later translated to English: *"this file is a full export of this repository's `src/models/index.ts`. If you have made changes to that file locally outside this repository, compare first to avoid overwriting them."*). No code change was required in the repository — the sandbox copy already passed `tsc` and all tests.

## 10. Known issues and limitations (all pre-existing, none introduced here)

1. **`bkash-refund.test.ts` flake** — "the stored calculation explains the amount" asserts `hoursBeforeSlot > 160` for a slot 7 days out; late in the UTC day it measures ~159.25 h. Recommended fix: `>= 156` or a fixed clock. Refund code untouched by this work.
2. **`customers.test.ts` flake** — same-timestamp CASH/BKASH payment ordering tie in customer history.
3. **Grant token is logged only when a grant/refresh actually fires** (cached tokens skip it by design) — a cold server process or an expired token produces it, which is the normal shape of a fresh sandbox run.
4. **`bkash_api_logs` has no TTL** — consider a TTL index in a later task if sandbox traffic accumulates.

## 11. Manual sandbox verification — pending (owner to perform)

1. **Transaction:** confirm sandbox `.env` (`BKASH_BASE_URL=https://tokenized.sandbox.bka.sh/v2/` + sandbox credentials) → `npm run dev` (cold start also logs Grant Token) → one booking → one sandbox payment → callback executes the payment.
2. **Find correlationId/invoice:** invoice format `KT<booking-code-without-dash><attempt>` (e.g. `KTUNRV7X1`), or `db.bkash_api_logs.find().sort({ts:-1}).limit(3)`.
3. **Mongo check:** `db.bkash_api_logs.find({invoice:"KTUNRV7X1"}).sort({ts:1})` → three records, same `correlationId`, token keys `[REDACTED]`.
4. **Disk check:** `logs/bkash-<today>.log` shows the request/response/callback lines for the same APIs.
5. **Export:** as Super Admin open `http://localhost:3000/api/admin/bkash-logs?invoice=KTUNRV7X1&format=txt` → `bkash-sandbox-transaction-log.txt` with the three sections.
6. **Shareability check:** search the file for the app key/secret, portal username/password and any JWT-looking strings — none may appear (`[REDACTED]` in place). Payment IDs, trxIDs, amounts, statuses, invoices stay readable — exactly what bKash QC needs.

## 12. Constraints honored & confirmation

Audit-first-then-implement ✅ · logging-only scope ✅ · no duplicate implementation ✅ · no unrelated code touched ✅ · no production transaction/configuration/database change ✅ · no migration ✅ · no real provider call in any automated test ✅ · no commit/push/deploy ✅ · fresh standalone ZIP/report, no overwrite/merge of earlier deliverables ✅ · payment-status fix (`PAID`) preserved and regression-tested ✅ · **manual sandbox verification not performed and not claimed — it belongs to the owner after the steps in §11.**
