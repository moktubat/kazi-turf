# bKash Tokenized Checkout — Audit & Implementation Report

**Project:** KAZI SPORTS ARENA (kazisports.com)
**Gateway:** bKash PGW Tokenized Payment V2 (Non-Beta), API Specification V1.2
**Date of work:** 2026-12-04
**Scope:** Full backend audit of the existing bKash integration, gap analysis against the spec and requirements, implementation of missing pieces, tests, and a hand-over package (changed files only).
**Deliverable:** `kazi-bkash-update.zip` (15 files: 6 modified, 7 new, 2 docs) + this report.

---

## 1. Executive summary

The existing codebase already contains a **mature, working bKash Tokenized Checkout V2 integration** — grant token, create payment, callback handling, execute/query verification, idempotent settlement, reconcile cron, anomaly handling and redacting QC logs. The confirmed sandbox transaction (200 BDT, `transactionStatus: Completed`, log dated 2026-12-04) is backed by real, correct code; **nothing in the working payment path was rewritten**.

The audit found three genuine gaps, all fixed today:

1. **Token lifecycle risks** — no protection against concurrent duplicate grant/refresh calls (bKash blocks the merchant for one hour after 2 refresh calls/hour), and refresh happened lazily at ~59 minutes instead of the spec-recommended 50th/55th minute.
2. **QC log leaks** — the sandbox log exposed the customer's `payerAccount` (wallet number), `payerReference` (phone) and the merchant portal username in clear text.
3. **No refund audit trail and no bKash Refund API access** — refunds were marked manually on the booking with only a free-text note; no structured record of amounts, rules, decisions, methods or references existed, and the bKash Refund / Refund Status APIs were not implemented at all.

All three were implemented additively. Verified: `tsc --noEmit` clean, `eslint` clean on all touched files, **vitest 570/571** (the single failure is pre-existing and reproducible on the unmodified codebase — see §7).

---

## 2. Audit of the existing implementation (what was found)

### 2.1 Payment flow — already correct and preserved

| Component | File | Finding |
| --- | --- | --- |
| Grant / Refresh Token | `src/server/payments/bkash.ts` | Implemented against non-beta `/tokenized-checkout/*` endpoints on the v2 base; tolerates legacy beta field names; credentials server-side only; alias env names (`BKASH_CHECKOUT_URL_*`) accepted. |
| Create Payment | `src/server/payments/start.ts` + `src/app/api/payments/bkash/create/route.ts` | Booking-code-only request, server-side amount (bKash minimum ৳10), hold/claim validation, atomic state transition, invoice `KT<code><attempt>`. |
| Callback | `src/app/api/payments/bkash/callback/route.ts` | Rate-limited; `paymentID` format-checked; payment looked up by ID in DB; query params treated as **hint only** — nothing trusted. |
| Execute / Verify | `src/server/payments/settle.ts` | Execute on success hint → Query Payment decides; amount/currency/invoice/paymentID/trxID verified; duplicate trxID blocked by unique partial index; in-flight dedup per payment; abandon handling after hold + grace. |
| Reconciliation | `src/server/payments/reconcile.ts` | Cron verification of pending payments; late-payment → `LATE_PAYMENT_REFUND` flagging. |
| Checkout URL safety | `bkash.ts` | Redirect host restricted to bKash domains. |
| Logging | `src/server/payments/bkashLog.ts` | JSON-line log to `logs/bkash-<date>.log`, sandbox-only by default, deep key redaction, fire-and-forget (never blocks payment). |

### 2.2 Refund-related code — manual-first already, but no audit trail

- Cancellation request flow (`ChangeRequestModel`, kind `CANCEL`) → staff/admin `cancelBooking` sets `paymentStatus: REFUND_PENDING` when money is in → Super Admin `recordRefund` marks `REFUNDED` with an optional note.
- **No structured refund record**: no amount, no applied rule, no decision metadata, no refund method, no transaction reference, no stored API exchange.
- **bKash Refund API: not implemented** (neither `/tokenized-checkout/refund/payment/transaction` nor `/tokenized-checkout/refund/payment/status`).
- **Refund amount policy: does not exist as machine-readable data.** The only policy in the codebase, docs or legal page is the owner's free-text tiers in Admin → Setup → Policies (`{ when, outcome }` strings). No percentages, time limits or sliding scale exist anywhere. Inventing one was forbidden, so the calculation was **not** implemented — this is the one open owner decision (see §8).

### 2.3 Spec findings (from the uploaded PDF, V1.2)

- Token lifecycle: refresh at the **50th/55th minute** of the 60-minute token; **never more than 2 refresh calls per hour** (violation = 1-hour block).
- Refund API: `POST /tokenized-checkout/refund/payment/transaction` — body `paymentId`, `refundAmount` (2 decimals), `trxId` (original), `reason`, `sku`; up to 10 partial refunds per trxID within `maxRefundableAmount` and 60 days.
- Refund Status API: `POST /tokenized-checkout/refund/payment/status` — body `paymentId`, `trxId`.
- Both require the same `Authorization: id_token` + `X-APP-Key` headers.

---

## 3. Changes made today

### 3.1 `src/server/payments/bkash.ts` (modified)
- **Concurrent grant/refresh deduplication:** all callers awaiting a token join one in-flight promise (`__ktBkashTokenInflight`); bKash's 2-refresh-per-hour limit can no longer be tripped by parallel payments or callbacks.
- **55-minute refresh margin** (`REFRESH_MARGIN_SEC = 300`): cache is considered stale ~55 min after issuance (spec-recommended window), with a 60-second floor.
- Re-check of the cache after joining the in-flight promise; refresh failure falls back to a fresh grant.
- **New:** `bkashRefund(...)` and `bkashRefundStatus(...)` with a `BkashRefundResult` parser (`COMPLETED` / `FAILED` / `UNKNOWN` + refundTrxId, originalTrxId, amounts, completedTime, bKash error code/message).
- Existing grant/create/execute/query/retry logic untouched.

### 3.2 `src/server/payments/bkashLog.ts` (modified)
- `SENSITIVE_KEY` regex extended: now also redacts **`username`**, **`payer`** (`payerAccount`, `payerReference`) and **`wallet`** keys.
- **Value-level URL scrubbing:** checkout URLs keep `paymentId` (correlation) but lose `hash`, `signature`, `token` query parameters.

### 3.3 `src/models/index.ts` (modified — additive)
- New `refundRecord` schema + `RefundRecordModel` covering the full audit list: bookingId/bookingCode, paymentId, providerPaymentId, providerTrxId, `slotTimes[]`, `requestedAt`, `requestedReason`, `collectedAmount`, `calculatedAmount` (deliberately `null`), `appliedRule`, `decision` (PENDING/APPROVED/REJECTED), `decisionNote`, `decidedBy`, `decidedAt`, `approvedAmount`, `method` (MANUAL/BKASH_API), `refundedAt`, `reference`, `status` (PENDING/APPROVED/REJECTED/PROCESSING/COMPLETED/FAILED), `bkashRequest`, `bkashResponse`, `lastError`, `createdAt`.
- Indexes: `bookingId`, `bookingCode`, `decision`, `{bookingCode, decision}`. No existing schema, field or index touched.

### 3.4 `src/server/admin/refunds.ts` (new)
- `openRefundReview` — Super Admin only; freezes the audit context; one open review per booking; refuses bookings without a pending refund or received bKash money.
- `decideRefund` — atomic one-time decision; approval requires an explicit amount **and** the applied rule; never moves money, never calls bKash.
- `completeManualRefund` — records a hand-paid refund (reference required) and flips the booking `REFUND_PENDING → REFUNDED` with the same guarded transition as the existing route.
- `executeBkashRefund` — **the only path to the bKash Refund API**; requires prior approval; atomic status claim (`APPROVED/FAILED → PROCESSING`) so double triggers fire exactly one refund; COMPLETED on success (stores the real request/response), FAILED on definitive bKash refusal (retryable, error stored), stays PROCESSING + `REFUND_UNKNOWN` error on transport failure (outcome unknown).
- `refreshBkashRefundStatus` — resolves a PROCESSING record via the Refund Status API **instead of re-triggering** the refund.
- `calculateEligibleRefund()` — the single hook point; returns `null` until the owner defines machine-readable rules.
- 7 new audit-log actions (`REFUND_REVIEW_OPENED`, `REFUND_APPROVED`, `REFUND_REJECTED`, `REFUND_COMPLETED_MANUAL`, `REFUND_COMPLETED_BKASH`, `REFUND_BKASH_UNKNOWN`, `REFUND_BKASH_FAILED`).

### 3.5 `src/schemas/admin.ts` (modified) + 3 new routes
- `refundDecisionSchema`, `refundExecuteSchema` (zod, with conditional required fields).
- `src/app/api/admin/bookings/[code]/refund-review/route.ts` — GET list / POST open review.
- `.../refund-review/decision/route.ts` — POST approve/reject.
- `.../refund-review/execute/route.ts` — POST `MANUAL` | `BKASH_API` | `BKASH_STATUS`.
- All Super-Admin-only via the existing `superAdminGuard` pattern; no cron, callback or booking action can reach the refund APIs.

### 3.6 `src/test/bkash-log.test.ts` (modified)
- Two expectations updated: `username` is now asserted `[REDACTED]` (previously asserted visible) — required by the masking spec.

---

## 4. Tests written and executed

| Suite | Tests | Result |
| --- | --- | --- |
| `src/test/bkash-token.test.ts` (new) | 13 | ✅ pass — grant success/failure, token caching, 55-min margin, refresh + refresh-failure fallback, **concurrent refresh dedup (1 call for 5 parallel requests)**, 401 re-auth retry, refund API request shape/parsing, host validation, full masking assertions |
| `src/test/bkash-refund.test.ts` (new) | 16 | ✅ pass — audit-context freeze, review guards, decision atomicity/approval rules, manual completion, bKash API refund (success/failure/unknown), status-check resolution, double-trigger protection (exactly one API call), "never auto-refund" assertions |
| `src/test/bkash-log.test.ts` | 3 | ✅ pass (2 expectations updated for username masking) |
| Full suite (`npx vitest run`) | 571 | **570 passed, 1 failed** — pre-existing, see §7 |

Verification commands: `tsc --noEmit` clean · `eslint` clean on all touched files.
Provider calls are fully mocked in tests — **no real bKash credentials used, no real transactions**.

---

## 5. Database changes required

- One new collection `refundrecords` (+4 indexes, created automatically by `connectDb()` on first use).
- Purely additive; no migration, no data backfill, no modified/dropped data. No approval-blocking migration exists.

---

## 6. Remaining partial / missing items

| Item | Status |
| --- | --- |
| Admin UI panel for refund reviews | Missing (API routes only). The existing Staff Desk refund flow keeps working; UI is a separate task. |
| Machine-readable refund calculation | Blocked on owner decision — the venue's policy exists only as free-text tiers; no percentages/time limits may be invented. Implement in `calculateEligibleRefund()` once rules are defined. |
| Pre-existing `customers.test.ts` failure | Not caused by this work (reproduces on pristine code). Cause: two seeded payments share a `createdAt` millisecond; `sort({createdAt: 1})` tie is unstable. Suggested one-line test fix in HOW-TO-TEST. |

## 7. Pre-existing failure detail (for the record)

`src/test/customers.test.ts` → "newest first, paged, each booking with its payments; status filter applies" expects payments `[BKASH 600, CASH 1400]` but Mongo returns them in unstable order when `createdAt` ties. Verified by running the identical test on a **pristine extraction** of the uploaded dump — it fails there too, so it is not a regression from today's changes.

## 8. Decisions required from the owner

1. **Refund rules as numbers** (e.g. "100% refund if cancelled ≥24h before slot, 50% within 24h, 0% within 2h") — until then admins enter the eligible amount + applied rule manually per refund.
2. Whether bKash API refunds will ever be used, or manual-only permanently (the API path is built but only reachable by an explicit Super-Admin action).

## 9. Next steps before production

1. Set `AUTH_URL=https://kazisports.com` in production (callback URL; the sandbox test used localhost — valid only there).
2. Add live `BKASH_*` credentials to production env only; never mix with sandbox values; never commit `.env`.
3. Stage-deploy, run one sandbox end-to-end payment, inspect `logs/bkash-*.log` for the new redactions.
4. Obtain bKash confirmation that the Refund API is enabled on the production agreement (`maxRefundableAmount`, 60-day window).
5. bKash QC sign-off, then a small-amount live transaction.

## 10. Deliverables

- `kazi-bkash-update.zip` — changed/new files only (repo-root-relative paths), with `CHANGES.md`, `HOW-TO-TEST.md` (test instructions incl. how to run each suite) and `docs/bkash-integration.md` (env vars, callback URL, token lifecycle, refund workflow, production checklist).
- This report.

---

# ADDENDUM (same day) — Owner-Approved Refund Policy implemented

The owner has now approved the refund rules as numbers, closing the one open decision from §8.1. Everything below was implemented on top of the integrated `kazi-bkash-update.zip` files; all original findings above remain part of the audit history. Where this addendum supersedes an earlier statement, it says so explicitly.

## A1. The owner-approved rules (source of truth)

- **Customer cancellation:** 48 hours or more before the booked slot → **100%**; 24 hours or more but under 48 → **50%**; under 24 hours → **0%**; **no-show → 0%**. Boundaries are explicit: exactly 48 h = 100%, exactly 24 h = 50%.
- **Cancellation by KAZI SPORTS ARENA:** **100%** of the amount actually paid.
- Refunds apply only to money **actually paid** (verified bKash advance / collected payments). Unpaid balances are never refunded.

## A2. Single policy source — NEW `src/lib/refund-policy.ts`

A pure, dependency-free module holds the rules once, used by BOTH the backend calculation and the customer-facing Refund Policy page, so the two can never drift: `calculateRefund()` (deterministic, self-explaining: percent, tier, rule text, base, rounded amount, slot start, hours before slot), boundary helpers, and the customer-facing tier lines (`APPROVED_REFUND_TIERS`, no-show and venue-cancel lines).

Key semantics (all covered by tests):
- Time is measured in plain UTC between the cancellation request and the **earliest booked slot start** (cancellations always cancel the whole booking).
- **No-show** = an explicit flag or a request at/after slot start → 0%.
- **Management cancellation** = no customer CANCEL change request on the booking → 100%, even without slot times.
- Unusable facts (no valid slot/request time) → `null` → manual decision with the rule recorded — never a made-up amount.
- **Payment allocation between multiple slots was NOT invented**: the booking-level collected amount is refunded once. If per-slot cancellation is ever added, the allocation rule must be defined first (reported per requirement 7; the current cancellation workflow has no partial-slot path, so no ambiguity is exercised).

## A3. Backend wiring (modified)

- `src/server/admin/refunds.ts` — `calculateEligibleRefund()` now has a real body (delegates to the policy module); `openRefundReview` detects venue cancellations (`customerRequested` flag), freezes the full `calculation` context on the record, and logs it in the audit action; **`decideRefund` accepts a ৳0 approval only when the policy itself calculated ৳0** (no-show / under-24h) — approving zero settles the booking (`REFUND_PENDING → REFUNDED`) with no execution step, and is rejected otherwise (supersedes the old "positive amount only" rule).
- `src/models/index.ts` + `src/types/ops.ts` — new additive `calculation` field on the refund record/schema; `createdAt` declared on the type. No existing field touched.
- `src/schemas/admin.ts` — `refundDecisionSchema` now allows `approvedAmount ≥ 0` (the zero case is validated server-side against the record).

## A4. Legal document (modified `src/data/legal.ts`)

- `refundConfig` default tiers are seeded from `APPROVED_REFUND_TIERS` — fresh installs show the approved percentages; the Policy page and the backend read the same constants (consistency is tested). If the venue saved custom tier text earlier, that text is shown and must be updated in Admin → Setup → Policies.
- `refundDoc()` now always states the no-show rule and the 100%-when-we-cancel rule; the "money actually paid" wording is kept. **No processing timeline is promised** — method/timing remain owner-editable and the default wording stays accurate and generic (no "7–10 working days" anywhere, enforced by a test). Interfaces (`RefundView`, `LegalDoc`, `advanceLines()`, `hasRefundRules()`, `r.tiers`, `r.method`, `r.timing`, `r.exceptions`) unchanged.

## A5. Admin refund UI — NEW `src/components/pages/admin/RefundReview.tsx`, modified `BookingPanel.tsx`

A Super-Admin-only section in the booking drawer (shown when payment status is `REFUND_PENDING`/`REFUNDED`): opens a review, shows the frozen facts and the policy calculation with a plain explanation of **why 100%, 50% or 0%** (percent, rule, hours before slot, base), approve (amount + rule, pre-filled) / reject (reason required), manual completion with reference, optional bKash Refund API action, refund-status check for `PROCESSING` records, retry after a definitive failure, and the full record timeline. Only Super Admins see it; the API routes were already `superAdminGuard`-protected.

## A6. Files in this addendum (all repo-root-relative)

| Label | File |
| --- | --- |
| NEW | `src/lib/refund-policy.ts` |
| NEW | `src/components/pages/admin/RefundReview.tsx` |
| NEW | `src/test/refund-policy.test.ts` |
| MODIFIED | `src/server/admin/refunds.ts` |
| MODIFIED | `src/models/index.ts` |
| MODIFIED | `src/types/ops.ts` |
| MODIFIED | `src/schemas/admin.ts` |
| MODIFIED | `src/data/legal.ts` |
| MODIFIED | `src/components/pages/admin/BookingPanel.tsx` |
| MODIFIED | `src/test/bkash-refund.test.ts` (deterministic 7-day-out slot; policy assertions; zero-approval tests) |
| NEW | `CHANGES.md` (in the zip) |

## A7. Test results (this addendum)

| Suite | Tests | Result |
| --- | --- | --- |
| `src/test/refund-policy.test.ts` (new) | 27 | ✅ — exactly 48 h → 100%; >48 h → 100%; exactly 24 h → 50%; 24–48 h → 50%; <24 h → 0%; no-show → 0%; management cancel → 100%; rounding to whole taka; partial advance; advance + counter base; duplicate payment; multi-slot earliest-slot rule; no invented allocation; unusable facts → null; **legal page ↔ backend consistency**; no unapproved processing timeline |
| `src/test/bkash-refund.test.ts` | 20 | ✅ — all previous refund workflow tests plus management-cancel 100%, stored-calculation explainability, ৳0-approval settle path, ৳0 guard |
| Full suite (`npx vitest run`) | 602 | **601 passed, 1 failed** — the same pre-existing `customers.test.ts` sort-tie flake documented in §7 (not refund-related; unchanged behaviour) |

`tsc --noEmit` clean · `eslint` clean on every touched file. No production credentials, transactions or deploys; bKash calls fully mocked.

## A8. Remaining before production (updated)

- Resolved since the original report: refund rules are now machine-readable (former §6 blocker and §8.1 decision closed).
- Still open: (1) if Admin → Setup → Policies holds older free-text tiers, update them to the approved percentages so the page matches the backend; (2) owner wording for refund **method/timing** (optional — the generic wording is accurate today); (3) the §6 admin-UI item is now delivered for refunds, but the pre-existing `customers.test.ts` flake (§7) still awaits its one-line sort fix; (4) the §9 production checklist (AUTH_URL, live credentials, bKash Refund API enablement, QC sign-off) applies unchanged.

## A9. Deliverables (this addendum)

- `kazi-refund-policy-update.zip` — only the NEW/MODIFIED files above, with `CHANGES.md` and this updated report.
- This report (updated in place).

---

# ADDENDUM C (same day) — bKash Production Readiness & Go-Live Preparation

Scope: prepare the working sandbox integration for REAL bKash production payments without changing any working behaviour. No real API calls, no transactions, no deployment, no commit/push, no database migrations. Credential/alias scheme preserved exactly (canonical `BKASH_*` names, `BKASH_CHECKOUT_URL_*` aliases accepted); the bKash-issued sandbox credentials remain valid for local testing on the working V2 base (the credential file's old beta base URL is intentionally NOT used).

## C1. Inspection result — what was already production-grade (no change)

| Area | Status | Evidence |
| --- | --- | --- |
| Grant Token / Refresh Token | **READY** | Spec-correct lifecycle: refresh at ~55 min of the 60-min token, max 2 refreshes/hour never exceeded (single in-flight grant/refresh across concurrent requests), 401/403 retried once with a forced fresh grant, refresh failure falls back to a fresh grant. |
| Token expiry & concurrency | **READY** | Cached on `globalThis` with `expiresAt` (TTL − 5 min, 60 s floor); parallel payments/callbacks join one in-flight promise. |
| Create Payment | **READY** | mode 0011 / intent sale, server-computed amount (advance, ৳10 min / ৳1M cap), invoice = booking-code+attempt, bKash-host-validated `bkashURL` only. |
| Execute / Query verification | **READY** | Success callback is a hint only; money confirmed by Execute/Query; `transactionStatus: "Completed"` + trxID required; amount/currency/invoice/paymentId/trxID mismatch → `MISMATCH` + `PAYMENT_ANOMALY`, never a confirmed booking. |
| Duplicate payment & callback protection | **READY** | Idempotent `settlePayment` (one in-flight per payment, conditional `PENDING → SUCCESS` inside a transaction); duplicate trxID rejected as anomaly; duplicate advance on a paid booking flagged for refund; captured-after-failure flagged. |
| Idempotent booking settlement | **READY** | All transitions are guarded conditional updates in transactions (booking + claims + payment together); late-payment path marks `LATE_PAYMENT_REFUND`. |
| Reconciliation | **READY** | 5-min cron (auth via `Authorization: Bearer CRON_SECRET`, fails closed without it) + poll helper (5 s/payment) + abandon-after-hold+2 min; budgeted cron loop. |
| Callback route | **READY** | Untrusted query params, lookup by paymentID, rate-limited (30/min/IP), duplicate callbacks return the recorded result, relative redirects (no open redirect). |
| Sensitive log redaction | **READY** | Deep key redaction (password/secret/token/Authorization/payer/wallet/username…), URL hash/signature params stripped, >500-char strings truncated; sandbox-only by default, off for live unless forced; never exposed via any route. |

## C2. Production blockers found and FIXED (code)

1. **Credentials could be sent to a misconfigured host.** The old `config()` accepted any non-empty `BKASH_BASE_URL`; a typo (or a non-bKash host) would still POST the app secret + portal password to it during Grant Token. **FIX** (`src/server/payments/bkash.ts`): new `assertBkashApiBase()` — https only, host must be `bka.sh`/`bkash.com` (or a subdomain); invalid base fails closed (`bkashConfigured() === false` → 503, credentials never leave). Covered by 12 new tests.
2. **A dev origin could become the live callback URL.** `AUTH_URL` (which builds `…/api/payments/bkash/callback`) was only *warned* about at startup. **FIX** (`src/server/payments/start.ts`): `assertPublicCallbackBase()` — in production the origin must parse, be https, and not be localhost/private (`10.`, `172.16–31.`, `192.168.`, `127.0.0.1`…); otherwise the payment refuses to start with a clear name-only server error and the generic customer message. Non-production keeps `http://localhost:3000` working (warns only).
3. **Configuration mistakes were silent or vague.** Missing vars produced a generic 503; wrong gateway was invisible. **FIX**: `bkashConfigProblem()` reports the missing variables **by name only** (logged server-side, never values, alias names included); `instrumentation.ts` now also checks `BKASH_BASE_URL` (https + bKash host) and logs an explicit startup banner `bKash environment: SANDBOX/LIVE` so a wrong gateway is obvious in the deploy log.

No working behaviour changed: same env names, same endpoints, same flows, same customer messages. All previous tests pass unchanged (one intentional test-message update from the refund addendum remains the only prior edit).

## C3. Environment & callback verification

- Sandbox `https://tokenized.sandbox.bka.sh/v2/` and production `https://tokenized.pay.bka.sh/v2/` both validated; switching environments is **configuration-only** (5 env values, zero code changes).
- Production callback resolves to exactly `https://kazisports.com/api/payments/bkash/callback` via `AUTH_URL=https://kazisports.com`; localhost cannot be used in production (enforced, not just documented).
- `.env.example` **NEW** (placeholders only — no real credentials, OTP or PIN appear in any deliverable file). The bKash-issued sandbox credentials are preserved in the local (uncommitted) `.env` of the dev workspace for local testing, on the V2 base.

## C4. Refund safety re-verified (not rebuilt)

- **READY** — Manual refunds remain the default (`completeManualRefund`, action `REFUND_COMPLETED_MANUAL`, reference required; never logged as an API refund — method stays `MANUAL`).
- **READY** — bKash Refund API reachable only via the Super-Admin-guarded execute route with an explicit `BKASH_API` action on an approved record; atomic claim prevents double execution; `PROCESSING` resolved by status check, never re-triggered.
- **READY** — No automatic execution anywhere: cron, callbacks, customer requests and booking cancellations never reach refund calls (covered by existing tests).

## C5. Files in this addendum (repo-root-relative)

| Label | File |
| --- | --- |
| MODIFIED | `src/server/payments/bkash.ts` (host guard, `bkashConfigProblem()`, fail-closed config) |
| MODIFIED | `src/server/payments/start.ts` (public-HTTPS callback guard) |
| MODIFIED | `src/instrumentation.ts` (gateway hygiene checks + environment banner) |
| NEW | `src/test/bkash-production-safety.test.ts` (12 tests) |
| NEW | `.env.example` (placeholders only) |
| NEW | `docs/hostinger-production-setup.md` (exact hPanel steps) |
| MODIFIED | `docs/bkash-integration.md` (refund section refreshed; "Production cutover" section added) |

## C6. Test & build results

| Check | Result |
| --- | --- |
| `tsc --noEmit` | ✅ clean |
| `eslint` on changed files | ✅ clean |
| `bkash-production-safety.test.ts` (new) | ✅ 12/12 — host guard (http/non-bKash/suffix-trick/garbage), fail-closed credentials, name-only problem reporting incl. alias fallback, public-HTTPS callback guard (production refuses localhost/private/http/missing; dev keeps localhost) |
| bKash + refund + payments suites | ✅ 97/97 (`bkash-token`, `bkash-log`, `bkash-refund`, `refund-policy`, `payments`, `payment-hold-restore`, `bkash-production-safety`) |
| Full Vitest suite | **613 passed / 1 failed** — the same pre-existing `customers.test.ts` payment-ordering flake from §7 (unrelated to bKash) |
| Production build (`next build`) | ✅ exit 0 |

No real bKash API call was made at any point; the HTTP layer stays fully mocked in tests.

## C7. Status by remaining work (READY / FIXED / PARTIAL / MISSING / BLOCKED)

**1. Code-side work — COMPLETE**
- Gateway host guard, public-HTTPS callback guard, startup configuration visibility, config problem reporting: **FIXED**. Token lifecycle, create/execute/query, settlement, reconciliation, redaction, callback handling, refund safety: **READY** (audited, unchanged).

**2. Work requiring live credentials — MISSING (waiting on bKash)**
- Live `BKASH_APP_KEY/SECRET/USERNAME/PASSWORD` are not issued yet. Set per `docs/hostinger-production-setup.md` §1; `BKASH_BASE_URL=https://tokenized.pay.bka.sh/v2/`. The app fails safely (payments unavailable + named reason in the log) until they are set.

**3. Work requiring bKash activation/approval — BLOCKED (external)**
- Production activation of the merchant wallet/agreement; confirmation that the Refund API is enabled on the production agreement (`maxRefundableAmount`, 60-day window); bKash QC sign-off on a live small-amount transaction (QC logs exist automatically for sandbox; for live, enable `BKASH_LOG=true` temporarily if bKash asks).

**4. Exact owner actions remaining** (order matters; details in `docs/hostinger-production-setup.md`)
1. hPanel → add the environment variables (§1 table): production Mongo, `AUTH_URL=https://kazisports.com`, `CRON_SECRET` (32+ chars), Resend live key + verified sender, Cloudinary, then the five **live** bKash values with `BKASH_BASE_URL=https://tokenized.pay.bka.sh/v2/`. Keep sandbox values out of production.
2. `npm ci` + `npm run build` in the application root, then **Restart** the app (mandatory after any env change).
3. Read the startup log: expect `bKash environment: LIVE (tokenized.pay.bka.sh)` and an **empty** `[config] Production configuration problems` list.
4. Register the 5-minute reconcile cron (`https://kazisports.com/api/cron/reconcile`, header `Authorization: Bearer <CRON_SECRET>` — cron-job.org supports headers; hPanel cron is refused by design without the secret).
5. Smoke checks (§5): https loads, sign-up works, checkout redirects to `*.bkash.com`, cron endpoint authorized.

**5. Controlled production UAT** (after activation; §7 of the Hostinger doc)
1. One small real advance payment on the cheapest slot; verify admin panel status + trxID in the merchant portal (amount match).
2. One policy cancellation (≥48 h) → verify the Super-Admin refund review shows the calculated amount → complete the manual refund → money lands on the wallet.
3. One failed/cancelled checkout → booking returns to payable/cancelled, no money captured; anomaly checks empty.
4. Re-run the cron check; confirm reconciliation summary is clean. Only then announce live payments.

Rollback: switch the five bKash env values back to sandbox and restart — no code changes, captured live money is handled via the merchant portal + refund workflow.

## C8. Deliverables (this addendum)

- `kazi-bkash-production-update.zip` — only the NEW/MODIFIED files of this addendum, with `CHANGES.md` and this updated report.
- This report (updated in place).
