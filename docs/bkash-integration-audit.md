# bKash PGW Tokenized Checkout — Integration Audit Report

**Project:** KAZI SPORTS ARENA (kazi-turf, Next.js)
**Integration:** bKash PGW Tokenized Payment V2 (Non-Beta), spec V1.2
**Report date:** 2026-12-04
**Status:** Sandbox integration **technically complete and verified**; QC blocked only by the shared sandbox test wallet being locked.

---

## 1. Scope of work

Full advance-payment integration for booking payments, built without Agreement (saved-wallet) APIs — customer pays the booking advance on bKash's hosted page each time. Delivered inside `workspace/kazi-turf`:

| Area | Files | What it does |
|---|---|---|
| bKash V2 client | `src/server/payments/bkash.ts` | Grant Token → Create Payment → Execute / Query against `/tokenized-checkout/*` on the v2 base; token caching + refresh; 30 s timeout per spec; tolerates legacy beta field names |
| Payment start | `src/server/payments/start.ts` | Creates a PENDING payment record, initiates bKash payment, enforces the 10 BDT bKash minimum |
| Settlement | `src/server/payments/settle.ts` | Confirms payments **only against bKash's own answers** (never the callback URL); idempotent — duplicate callbacks return the recorded result; restores slot holds on failure |
| Callback route | `src/app/api/payments/bkash/callback/route.ts` | Receives bKash's browser redirect; validates `paymentID` format, rate-limited, DB lookup before settlement |
| Reconcile cron | `src/server/payments/reconcile.ts` + `/api/cron/reconcile` | Pending payments older than 90 s re-queried via Query Payment and settled |
| Request tracing | `src/instrumentation.ts` | Correlation ID per request for support/debugging |
| **QC audit log** | `src/server/payments/bkashLog.ts` (new) | Writes `logs/bkash-<YYYY-MM-DD>.log` — one JSON line per event |
| Tests | `src/test/bkash-client.test.ts` (17), `src/test/bkash-log.test.ts` (5), payments/cron suites | See §4 |

---

## 2. Security decisions

1. **Credentials server-side only.** `BKASH_APP_KEY`, `BKASH_APP_SECRET`, `BKASH_USERNAME`, `BKASH_PASSWORD` are read server-side via env (canonical names first, `BKASH_CHECKOUT_URL_*` aliases from bKash's credential file accepted). Never exposed to the browser, never logged.
2. **Username is the merchant wallet number** (sandbox: `01770618567`) — not the business name. API password is bKash-issued, distinct from the portal login and wallet PIN.
3. **Sandbox/live selection by `BKASH_BASE_URL` only** (`tokenized.sandbox.bka.sh` ↔ `tokenized.pay.bka.sh`). A boolean `BKASH_TOKENIZED_SANDBOX` flag was evaluated and **rejected as redundant** — it carries no information the base URL doesn't, and dual config invites flag/URL mismatch.
4. **Checkout host allow-list.** `assertBkashUrl()` refuses to redirect anywhere except `*.bka.sh` / `*.bkash.com` over HTTPS.
5. **Log redaction before writing.** Sensitive keys (password, app secret, tokens, authorization, signature, hash, `app[-_]?key`) are replaced with `[REDACTED]`; paymentID/trxID/amount/invoice/status stay readable. Oversized values truncated. Logging never throws and falls back to `console.warn` — a full disk cannot break a checkout.
6. **Log policy:** auto-on for sandbox (the QC phase), **off for live traffic** by default; overrides `BKASH_LOG=true|false`, `BKASH_LOG_DIR=…`.

---

## 3. QC log verification (simulated round-trip)

A generator script ran the **real client** against stubbed bKash answers to validate the log end-to-end (`download/bkash-QC-log-example.log`). Captured sequence for invoice `KT0JE1KP5001`, BDT 500:

```
grant-token  request/response (200, id_token redacted)
create       request/response (200, paymentID TR0011QC9XJ8DL…, bkashURL sandbox.payment.bkash.com)
callback     status=success
execute      request/response (200, trxID CDH00MS55A, transactionStatus "Completed")
```

No secret value appears anywhere in the file — confirmed by test assertion (`expect(text).not.toContain(...)`).

---

## 4. Verification results

| Check | Result |
|---|---|
| `src/test/bkash-client.test.ts` (V2 contract, token refresh, host allow-list, error mapping) | **17 / 17 pass** |
| `src/test/bkash-log.test.ts` (redaction, truncation, on/off rules, round-trip capture) | **5 / 5 pass** |
| `payments.test.ts` + `payment-hold-restore.test.ts` + `cron.test.ts` (regression) | **32 / 32 pass** |
| `tsc --noEmit` | Clean |
| `eslint` (all touched files) | Clean |
| Visual/log inspection of sample output | Matches expected event sequence |

---

## 5. Live sandbox testing (2026-12-04, localhost)

**Environment:** `npm run dev` at `http://localhost:3000/`, sandbox base URL, real sandbox credentials. Test customer wallet `01770618575`, OTP `123456`, PIN `12121`.

**Observed:** three payment attempts (BDT 200, invoices `KTS9ZURU1/2/3`) — Create Payment returned `200` each time; bKash redirected the browser back to the callback route each time (`status=failure`); settlement correctly fell through to Query Payment.

**Query Payment result each time:**

```json
"verificationStatus": "Incomplete",
"transactionStatus": "Initiated"
```

**Diagnosis:** bKash's sandbox checkout showed **"Payment Failed — Your wallet is locked."** The payment never completed at bKash's side; the integration handled the failures correctly. No code defect.

**Evidence captured in `logs/bkash-2026-12-04.log`** (already redacted, safe to share):
- ✅ CREATE PAYMENT: 3 × HTTP 200 with `paymentID` + `bkashURL`
- ✅ CALLBACK: 3 × redirect received with `paymentID` and `status=failure`
- ✅ QUERY PAYMENT: 3 × HTTP 200, correctly showing `Initiated` / `Incomplete`
- ⚠️ GRANT TOKEN: absent from the capture — token was served from cache on a warm server; **cold-start a fresh dev server before the next capture so the grant request/response is logged**
- ❌ EXECUTE PAYMENT: not yet captured — requires one successful payment

---

## 6. Open items (in order)

1. **Sandbox wallet unlock** — wait 15–30 min or ask the bKash team to reset test wallet `01770618575` ("wallet is locked"). No code change involved.
2. **One successful sandbox transaction** — completes the QC log (adds Grant Token + Execute Payment with `transactionStatus: "Completed"`), then send the day's log file to bKash.
3. **bKash QC acceptance** → live credentials issued to the designated email.
4. **Go-live env change (hosting dashboard, not repo):** live `BKASH_BASE_URL=https://tokenized.pay.bka.sh/v2/` + live credentials; callback resolves to `https://kazisports.com/api/payments/bkash/callback` automatically once `AUTH_URL` is the live domain.
5. **Go-live info to bKash:** merchant wallet number; PGW display name "KAZI SPORTS ARENA"; single contact email; logo URL — 128×128 px, `.png`, ≤ 10 KB, named per merchant, hosted on own server over HTTPS, fixed URL.
6. **Post-live:** schedule the reconcile cron (`CRON_SECRET` bearer) every 5 min; one small real transaction to confirm.

---

## 7. Artifacts

- `download/kazi-turf-bkash-integration.zip` — full patch: client, logger, callback route, instrumentation, `.env.example`, 2 test files, `docs/bkash-integration.md`
- `download/bkash-integration.md` — integration doc (§5 added: bKash QC log / go-live handover)
- `download/bkash-QC-log-example.log` — verified sample of the QC log to be sent to bKash
- `scripts/generate-sample-bkash-log.mts` — generator used for §3

---

## 8. Assumptions & notes

- QC log uses UTC dates (`bkash-<UTC date>.log`).
- The log design assumes a persistent filesystem (VPS / `next start`). On serverless hosting, set `BKASH_LOG_DIR` to a mounted volume or rely on platform logs.
- Sandbox customer wallets are **shared across all bKash sandbox merchants** — the wallet lock observed was not caused by this integration's attempts alone.
