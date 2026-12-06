# bKash Payment Status Audit — Booking `paymentStatus: PARTIALLY_PAID` with ৳0 Balance

**Date:** 2026-12-05 · **Project:** KAZI SPORTS ARENA (`work/kazi-turf`) · **Standalone report** (does not modify or extend any previous report).

**Trigger:** Sandbox payment for booking `KT-UNRV7X` succeeded and verified in MongoDB (booking `858c1e26-d54b-4160-ac2f-4acfc75d9ab8`, invoice `KTUNRV7X1`, ৳200 BDT, bKash paymentID `TR0011Y7cc9KV1796458789759`, trxID `DL590QJ2DT`), yet the booking shows `paymentStatus: PARTIALLY_PAID` although total = ৳200, paid = ৳200, balance = ৳0.

---

## 1. Root cause (exact)

The booking's `advanceAmount` can legitimately equal its `total`. Night slots (00:00–06:00 Dhaka) default to a **100% advance** (`Policies.nightAdvancePercent: 100`, `src/data/site.ts`), and `advanceAmount()` (`src/lib/advance.ts`) caps the advance at `Math.min(total, …)` — so for a 100% advance the quote produces `advanceAmount = total`, `balanceAmount = 0`.

When bKash verifies the payment, `applyCompleted()` in `src/server/payments/settle.ts` **hardcoded** the confirmation write:

```ts
{ $set: { bookingStatus: "CONFIRMED", paymentStatus: "PARTIALLY_PAID" } }
```

with no comparison against the booking total. The rest of the codebase uses the convention *"PAID when the money received covers the total, PARTIALLY_PAID otherwise"* (`cashIn`/counter-charge helpers in `src/server/admin/operations.ts`, `src/server/admin/walkin.ts`), but the online bKash settlement path did not follow it. KT-UNRV7X (total = advance = ৳200, balance ৳0) therefore stayed `PARTIALLY_PAID` forever — no code path ever revisits a confirmed booking's payment status, so nothing corrected it afterwards.

**This was a display/semantics bug, not a money bug:** the payment record, verified amount, trxID, claims confirmation and audit trail were all correct.

## 2. Scenarios audited (before the fix)

| Scenario | Path | Paid-amount semantics before | Verdict |
| --- | --- | --- | --- |
| Partial advance (e.g. 30%) confirmed online | `settle.ts` | `PARTIALLY_PAID`, `balanceAmount` untouched (frozen at quote time) | Correct |
| 100% advance confirmed online | `settle.ts` | **`PARTIALLY_PAID` hardcoded, balance ৳0** | **Wrong → fixed** |
| Balance collected at counter | `operations.ts cashIn` | `PARTIALLY_PAID → PAID` | Correct (convention source) |
| Counter discount / additional charge | `operations.ts:419/523` | `paid > 0 && total <= paid ? PAID : PARTIALLY_PAID`, balance recomputed | Correct |
| Walk-in with advance / without | `walkin.ts:169` | `paid >= total ? PAID : PARTIALLY_PAID` | Correct |
| Walk-in with no advance (৳0) | `bookings/index.ts` | `PARTIALLY_PAID` + balance = total, ৳0 received — **intentional** (whole price due at venue) | Correct, unchanged |
| Multiple successful payments | `settle.ts` | Second advance on an already-paid booking is flagged as a `PAYMENT_ANOMALY` ("Refund it."); only verified SUCCESS payments ever count (`refundContext` sums `status: "SUCCESS"` only) | Correct |
| Pending/failed/unverified payments | everywhere | Never counted toward paid (status gates + amount/trx verification) | Correct |
| Refunds | `admin/refunds.ts`, `operations.ts cancelBooking:626` | Refund review opens from `REFUND_PENDING`/`REFUNDED`; staff cancellation of a `PAID` booking already goes to `REFUND_PENDING` (`moneyIn` includes `PAID`); manual/API refunds both set `REFUNDED`; collected amount = sum of SUCCESS bKash payments only | Correct — refund flows work identically for `PAID` and `PARTIALLY_PAID` |

Only **one producer** of the status was wrong. All consumers already handle `PAID` correctly (`canCollectBalance` requires `balanceAmount > 0`, `canCheckOut`/`editDiscount`/`editCharge` accept both statuses, `cancelBooking` refunds money on both, customer DTO `balanceDue` is 0 unless `PARTIALLY_PAID`).

## 3. Files created / modified

| Label | File | Change |
| --- | --- | --- |
| MODIFIED | `src/server/payments/settle.ts` | `applyCompleted()` now computes `paidInFull = p.amount > 0 && cur.total <= p.amount` and writes `paymentStatus: paidInFull ? "PAID" : "PARTIALLY_PAID"` (plus `balanceAmount: 0` when paid in full, defensively). The `confirmedBooking` object passed to the confirmation email mirrors the same values. Comment documents the convention and the KT-UNRV7X case. No other logic touched. |
| MODIFIED | `src/test/payments.test.ts` | New `describe("fully-paid advance (100% night advance)")` with 3 regression tests (below); the existing partial-advance test now also asserts `balanceAmount = total − advance > 0`. |

No new runtime files; no changes to the bKash client, token refresh, callback flow, refund policy or database schema.

## 4. Behavior before → after

| | Before | After |
| --- | --- | --- |
| Advance < total (e.g. 30% of ৳1600) | `CONFIRMED` / `PARTIALLY_PAID`, balance ৳1120 | Unchanged |
| Advance = total (100% night advance, KT-UNRV7X) | `CONFIRMED` / **`PARTIALLY_PAID`**, balance ৳0 — looks like money is still owed; appears in balance-due counts/reminders with ৳0 | `CONFIRMED` / **`PAID`**, balance ৳0 |
| Confirmation email | Mirrored the hardcoded status | Mirrors the computed status |
| Refund/cancellation after full online payment | Worked (`cancelBooking` treats `PAID` like `PARTIALLY_PAID`) but from a wrong-looking state | Same behavior, from the correct state |
| Counter paths, walk-ins, no-advance walk-ins | — | Unchanged |

## 5. Tests executed (actual results)

| Check | Result |
| --- | --- |
| `npx tsc --noEmit` | ✅ clean |
| `npx eslint src/server/payments/settle.ts src/test/payments.test.ts` | ✅ clean |
| `vitest run src/test/payments.test.ts` | ✅ **12/12** (9 pre-existing + 3 new): new tests are (a) 100% advance → `PAID`, balance ৳0; (b) partial advance → still `PARTIALLY_PAID` with correct balance; (c) fully-paid booking cancelled by a Super Admin → `REFUND_PENDING` (refund path unaffected). All bKash HTTP is mocked — no real provider calls. |
| `vitest run` on bKash + refund suites (`bkash-refund`, `refund-policy`, `bkash-token`, `bkash-log`, `bkash-production-safety`, `payment-hold-restore`) | ✅ 88/88 |
| Full Vitest suite | **616 passed / 1 failed** — the same **pre-existing** `customers.test.ts` "newest first, paged … status filter applies" ordering flake that already failed before this change (same-timestamp CASH/BKASH payment sort tie in the customer-history listing; unrelated to this fix, see "Remaining issues"). |

No real bKash API call, transaction, production change, deployment, commit/push or database migration was performed.

## 6. Remaining issues / statuses

- **FIXED** — online settlement of a fully-covered advance now records `PAID`.
- **READY** — partial advances, counter collection, walk-ins, multiple payments, failed payments and refund flows audited and unchanged where already correct.
- **PARTIAL — existing data:** bookings confirmed **before** this fix with a 100% advance (like `KT-UNRV7X` in the local MongoDB) still carry the wrong stored status. Per the task restrictions no data change or migration was executed. The safe one-off correction, to be run manually **only after explicit approval**, is a status recomputation from the verified payment sum, e.g.:

  ```js
  // mongosh — recompute paymentStatus for confirmed bookings whose verified bKash advance covers the total
  db.payments.aggregate([{ $match: { provider: "BKASH", status: "SUCCESS" } },
    { $group: { _id: "$bookingId", paid: { $sum: "$amount" } } }]).forEach(p => {
    const b = db.bookings.findOne({ id: p._id, bookingStatus: "CONFIRMED",
      paymentStatus: { $in: ["PARTIALLY_PAID", "PAID"] } });
    if (b && p.paid >= b.total && b.paymentStatus !== "PAID")
      db.bookings.updateOne({ id: b.id, paymentStatus: "PARTIALLY_PAID" },
        { $set: { paymentStatus: "PAID", balanceAmount: 0 } });
  });
  ```

  It is idempotent, touches only confirmed bookings, and never lowers a status. Not executed here.
- **PRE-EXISTING (unrelated)** — the `customers.test.ts` ordering flake (customer-history payment list tie-break); recommend a stable secondary sort key by payment ID in a separate task.

## 7. Risks & limitations

- The regression test emulates the 100% advance by setting `advanceAmount = total` on a normal (noon) booking rather than booking a real 02:00 slot — the fixture pricing has no night-slot rates, and the settled code path is identical either way.
- Any booking whose stored `total` was later changed by staff is unaffected: settlement compares against the `total` present at confirmation time, and counter adjustments already recompute `paymentStatus` themselves.
- Outcomes are status-visible only through admin/customer screens; no migration is bundled, so old rows keep the old status until the optional one-off correction is approved and run.
- The fix was not exercised against the live bKash sandbox (no real transactions allowed); it is covered by the mocked-money-path integration tests against a real MongoDB replica set.
