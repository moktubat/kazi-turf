// Refund workflow tests: audit record, admin decision, manual completion and the optional
// (always explicit) bKash Refund API action. The bKash HTTP layer is mocked — no real
// refunds are ever attempted. Everything else runs against real MongoDB so the guarded
// state transitions behave as in production.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/payments/bkash", () => ({
    bkashConfigured: () => true,
    bkashCreate: vi.fn(),
    bkashExecute: vi.fn(),
    bkashQuery: vi.fn(),
    bkashRefund: vi.fn(),
    bkashRefundStatus: vi.fn(),
}));

import { addDays, dhakaToUtc } from "@/lib/time";
import { BookingModel, PaymentModel, RefundRecordModel } from "@/models";
import type { ServerUser } from "@/server/auth/session";
import { requestChange } from "@/server/bookings/account";
import { cancelBooking } from "@/server/admin/operations";
import {
    completeManualRefund,
    decideRefund,
    executeBkashRefund,
    listRefundReviews,
    openRefundReview,
    refreshBkashRefundStatus,
} from "@/server/admin/refunds";
import { plain } from "@/server/db/util";
import { bkashCreate, bkashExecute, bkashRefund, bkashRefundStatus, type BkashRefundResult, type RemotePayment } from "@/server/payments/bkash";
import { settlePayment } from "@/server/payments/settle";
import { startBkashPayment } from "@/server/payments/start";
import { createBooking } from "@/server/bookings";
import type { Booking } from "@/types/booking";
import type { Payment, RefundRecord } from "@/types/ops";
import { startDb, resetDb, stopDb } from "./helpers";
import { todayDhaka } from "@/lib/time.server";

const customer: ServerUser = {
    id: "u-cust", name: "Test Customer", role: "CUSTOMER", phone: "01711111111", email: null, branchIds: [], permissions: [],
};
const admin = (id: string): ServerUser => ({
    id, name: id, role: "SUPER_ADMIN", phone: "01354490362", email: null, branchIds: [], permissions: [],
});
const staff: ServerUser = {
    id: "u-staff", name: "Staff", role: "STAFF", phone: "01354490363", email: null, branchIds: [], permissions: [],
};

// A slot 7 days out: every customer cancellation in this file is then > 48 hours ahead,
// so the owner-approved policy calculates a deterministic 100% regardless of when tests run.
const cell = async () => dhakaToUtc(addDays(await todayDhaka(new Date()), 7), 12 * 60).toISOString();

const done = (p: Payment, over: Partial<RemotePayment> = {}): RemotePayment => ({
    state: "COMPLETED", paymentId: p.providerPaymentId, trxId: "TRX1", amount: p.amount, currency: "BDT", invoice: p.invoice, ...over,
});

const getBooking = async (code: string) => plain<Booking>(await BookingModel.findOne({ bookingCode: code }).lean());

/** Book, pay the advance via bKash (verified), so the booking holds money that can be refunded. */
async function paidBooking() {
    const dto = await createBooking(customer, { pitchId: "bogura-b", cellStarts: [await cell()], phone: customer.phone });
    await startBkashPayment(customer, dto.code); // creates the PENDING BKASH payment
    const booking = await getBooking(dto.code);
    const payment = plain<Payment>(await PaymentModel.findOne({ bookingId: booking.id, provider: "BKASH" }).lean());
    vi.mocked(bkashExecute).mockResolvedValue(done(payment));
    expect(await settlePayment(payment.id, "success")).toBe("CONFIRMED");
    return { code: dto.code, bookingId: booking.id, payment };
}

/** Customer asks to cancel, then an admin cancels the paid booking: money becomes REFUND_PENDING. */
async function refundPendingBooking() {
    const b = await paidBooking();
    await requestChange(customer, b.code, { kind: "CANCEL", reason: "Cannot make it that day" });
    const adminUser = admin("u-admin");
    await cancelBooking(adminUser, b.code, "Customer cancellation request");
    return { ...b, adminUser };
}

const refundDto = (over: Partial<BkashRefundResult> = {}): BkashRefundResult => ({
    state: "COMPLETED", refundTrxId: "RF1", originalTrxId: "TRX1", refundAmount: 100, completedTime: "2026-12-04T18:00:00:000 GMT+0600", ...over,
});

beforeAll(startDb, 180_000);
afterAll(stopDb);
beforeEach(async () => {
    await resetDb();
    process.env.AUTH_URL = "http://localhost:3000";
    vi.mocked(bkashCreate).mockReset().mockResolvedValue({ paymentId: "PID1", redirectUrl: "https://sandbox.payment.bkash.com/x" });
    vi.mocked(bkashExecute).mockReset();
    vi.mocked(bkashRefund).mockReset();
    vi.mocked(bkashRefundStatus).mockReset();
});

describe("refund review (audit trail)", () => {
    it("freezes the audit context: slots, request time, collected amount, bKash references", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);

        expect(record.decision).toBe("PENDING");
        expect(record.status).toBe("PENDING");
        expect(record.bookingCode).toBe(b.code);
        expect(record.collectedAmount).toBe(b.payment.amount);
        expect(record.providerPaymentId).toBe(b.payment.providerPaymentId);
        expect(record.providerTrxId).toBe("TRX1");
        expect(record.slotTimes).toHaveLength(1);
        expect(record.requestedAt).toBeTruthy(); // the CANCEL change request's timestamp
        expect(record.requestedReason).toBe("Cannot make it that day");
        // Owner-approved policy, frozen on the record: slot is 7 days out, so a customer
        // cancellation is 100% of what was paid.
        expect(record.calculatedAmount).toBe(b.payment.amount);
        expect(record.calculation?.percent).toBe(100);
        expect(record.calculation?.tier).toBe("FULL");
        expect(record.calculation?.base).toBe(b.payment.amount);
        expect(record.calculation?.amount).toBe(b.payment.amount);
        expect(record.calculation?.rule).toContain("100% refund");
        expect(bkashRefund).not.toHaveBeenCalled();
    });

    it("reuses the open review instead of creating a second one", async () => {
        const b = await refundPendingBooking();
        await openRefundReview(b.adminUser, b.code);
        await expect(openRefundReview(b.adminUser, b.code)).rejects.toThrow(/already open/);
    });

    it("only a Super Admin can open a review", async () => {
        const b = await refundPendingBooking();
        await expect(openRefundReview(staff, b.code)).rejects.toThrow(/Super Admin/);
    });

    it("cannot open a review when no refund is pending", async () => {
        await paidBooking(); // confirmed, nothing pending
        const dto = await BookingModel.findOne({}).lean<{ bookingCode: string }>();
        await expect(openRefundReview(admin("u-admin"), dto!.bookingCode)).rejects.toThrow(/no pending refund/);
    });
});

describe("admin decision", () => {
    it("approval records the amount and the applied rule, but never moves money", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);

        const decided = await decideRefund(b.adminUser, record.id, {
            decision: "APPROVED",
            approvedAmount: b.payment.amount,
            appliedRule: "Full advance refund — slot untouched (owner instruction)",
            note: "Valid cancellation",
        });

        expect(decided.decision).toBe("APPROVED");
        expect(decided.status).toBe("APPROVED");
        expect(decided.approvedAmount).toBe(b.payment.amount);
        expect(decided.appliedRule).toContain("Full advance refund");
        expect(decided.decidedBy).toBe("u-admin");
        expect(bkashRefund).not.toHaveBeenCalled(); // approval alone never touches bKash
        expect((await getBooking(b.code)).paymentStatus).toBe("REFUND_PENDING"); // unchanged
    });

    it("approval without an amount or a rule is rejected", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await expect(decideRefund(b.adminUser, record.id, { decision: "APPROVED" })).rejects.toThrow(/needs an amount/);
        await expect(decideRefund(b.adminUser, record.id, { decision: "APPROVED", approvedAmount: 100 })).rejects.toThrow(/rule/i);
    });

    it("rejection stores the reason; the record is final", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        const decided = await decideRefund(b.adminUser, record.id, { decision: "REJECTED", note: "Slot already used" });
        expect(decided.status).toBe("REJECTED");
        expect(decided.decisionNote).toBe("Slot already used");
        await expect(decideRefund(b.adminUser, record.id, { decision: "APPROVED", approvedAmount: 1, appliedRule: "x" })).rejects.toThrow(/already decided/);
    });

    it("a decision can only be made once (atomic claim)", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await expect(
            Promise.all([
                decideRefund(b.adminUser, record.id, { decision: "APPROVED", approvedAmount: 100, appliedRule: "r" }),
                decideRefund(b.adminUser, record.id, { decision: "REJECTED", note: "n" }),
            ])
        ).rejects.toThrow(/already decided/);
    });
});

describe("manual refund execution", () => {
    it("records the manual payment and marks the booking refunded", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await decideRefund(b.adminUser, record.id, { decision: "APPROVED", approvedAmount: b.payment.amount, appliedRule: "Full advance" });

        const completed = await completeManualRefund(b.adminUser, record.id, { reference: "CASH-RC-0091" });

        expect(completed.status).toBe("COMPLETED");
        expect(completed.method).toBe("MANUAL");
        expect(completed.reference).toBe("CASH-RC-0091");
        expect(completed.refundedAt).toBeTruthy();
        expect(bkashRefund).not.toHaveBeenCalled(); // manual path never calls bKash
        expect((await getBooking(b.code)).paymentStatus).toBe("REFUNDED");
    });

    it("cannot complete a review that was not approved", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await expect(completeManualRefund(b.adminUser, record.id, { reference: "X" })).rejects.toThrow(/Only an approved refund/);
    });
});

describe("optional bKash API refund (explicit admin action only)", () => {
    const approve = async (recordId: string, amount: number, adminUser: ServerUser) =>
        decideRefund(adminUser, recordId, { decision: "APPROVED", approvedAmount: amount, appliedRule: "Full advance" });

    it("executes the refund for the approved amount and stores the real API exchange", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await approve(record.id, b.payment.amount, b.adminUser);
        vi.mocked(bkashRefund).mockResolvedValue(refundDto({ refundAmount: b.payment.amount }));

        const completed = await executeBkashRefund(b.adminUser, record.id, { reason: "Cancelled booking" });

        expect(completed.status).toBe("COMPLETED");
        expect(completed.method).toBe("BKASH_API");
        expect(completed.reference).toBe("RF1");
        expect(completed.bkashRequest).toMatchObject({ trxId: "TRX1", refundAmount: `${b.payment.amount.toFixed(2)}` });
        expect(completed.bkashResponse).toMatchObject({ state: "COMPLETED", refundTrxId: "RF1" });
        expect((await getBooking(b.code)).paymentStatus).toBe("REFUNDED");
        expect(bkashRefund).toHaveBeenCalledTimes(1);
    });

    it("cannot trigger a refund on a review that was not approved", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await expect(executeBkashRefund(b.adminUser, record.id, { reason: "x" })).rejects.toThrow(/Approve the refund review/);
        expect(bkashRefund).not.toHaveBeenCalled();
    });

    it("a definitive bKash failure marks the record FAILED (retryable), never COMPLETED", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await approve(record.id, b.payment.amount, b.adminUser);
        vi.mocked(bkashRefund).mockResolvedValue(refundDto({ state: "FAILED", message: "Insufficient balance in merchant wallet" }));

        const failed = await executeBkashRefund(b.adminUser, record.id, { reason: "Cancelled booking" });
        expect(failed.status).toBe("FAILED");
        expect(failed.lastError).toContain("Insufficient balance");
        expect((await getBooking(b.code)).paymentStatus).toBe("REFUND_PENDING"); // not refunded

        // Retry after the failure: allowed, and it succeeds this time.
        vi.mocked(bkashRefund).mockResolvedValue(refundDto());
        const retried = await executeBkashRefund(b.adminUser, record.id, { reason: "Cancelled booking" });
        expect(retried.status).toBe("COMPLETED");
    });

    it("an unknown outcome stays PROCESSING; the status check — not a re-trigger — resolves it", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await approve(record.id, b.payment.amount, b.adminUser);
        vi.mocked(bkashRefund).mockRejectedValue(new Error("fetch failed"));

        await expect(executeBkashRefund(b.adminUser, record.id, { reason: "x" })).rejects.toThrow(/bKash did not answer/);
        const stuck = plain<RefundRecord>(await RefundRecordModel.findOne({ id: record.id }).lean());
        expect(stuck.status).toBe("PROCESSING");
        expect((await getBooking(b.code)).paymentStatus).toBe("REFUND_PENDING");

        vi.mocked(bkashRefundStatus).mockResolvedValue(refundDto({ refundTrxId: "RF2" }));
        const resolved = await refreshBkashRefundStatus(b.adminUser, record.id);
        expect(resolved.status).toBe("COMPLETED");
        expect(resolved.reference).toBe("RF2");
        expect((await getBooking(b.code)).paymentStatus).toBe("REFUNDED");
        expect(bkashRefund).toHaveBeenCalledTimes(1); // never re-attempted
    });

    it("two admins triggering together fire exactly one bKash refund", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await approve(record.id, b.payment.amount, b.adminUser);
        vi.mocked(bkashRefund).mockResolvedValue(refundDto());

        const results = await Promise.allSettled([
            executeBkashRefund(b.adminUser, record.id, { reason: "x" }),
            executeBkashRefund(admin("u-admin-2"), record.id, { reason: "x" }),
        ]);
        expect(bkashRefund).toHaveBeenCalledTimes(1);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
        expect((await RefundRecordModel.findOne({ id: record.id }).lean<RefundRecord>())?.status).toBe("COMPLETED");
    });

    // The API log context must point at the ORIGINAL payment attempt (same correlation id as its
    // grant/create/execute logs), read from the database — not invented by the caller.
    const originalCtx = async (b: Awaited<ReturnType<typeof refundPendingBooking>>) => {
        const p = plain<Payment>(await PaymentModel.findOne({ id: b.payment.id }).lean());
        expect(p.invoice).toBeTruthy();
        return { correlationId: p.id, bookingRef: b.code, invoice: p.invoice, paymentId: p.providerPaymentId };
    };

    it("E: the refund call carries the ORIGINAL payment's log context", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await approve(record.id, b.payment.amount, b.adminUser);
        vi.mocked(bkashRefund).mockResolvedValue(refundDto());

        await executeBkashRefund(b.adminUser, record.id, { reason: "Cancelled booking" });

        expect(bkashRefund).toHaveBeenCalledTimes(1);
        const expected = await originalCtx(b);
        expect(expected.paymentId).toBe("PID1");
        expect(vi.mocked(bkashRefund).mock.calls[0][1]).toEqual(expected);
    });

    it("F: the refund-status check carries the same original payment context", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await approve(record.id, b.payment.amount, b.adminUser);
        vi.mocked(bkashRefund).mockRejectedValue(new Error("fetch failed")); // outcome unknown → PROCESSING
        await expect(executeBkashRefund(b.adminUser, record.id, { reason: "x" })).rejects.toThrow(/bKash did not answer/);

        vi.mocked(bkashRefundStatus).mockResolvedValue(refundDto());
        await refreshBkashRefundStatus(b.adminUser, record.id);

        expect(bkashRefundStatus).toHaveBeenCalledTimes(1);
        const expected = await originalCtx(b);
        const [pid, trx, ctx] = vi.mocked(bkashRefundStatus).mock.calls[0];
        expect([pid, trx]).toEqual(["PID1", "TRX1"]);
        expect(ctx).toEqual(expected);
        expect(vi.mocked(bkashRefund).mock.calls[0][1]).toEqual(expected); // same context on both calls
    });

    it("G: a partial (50%) refund sends exactly the approved half", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        const half = b.payment.amount / 2;
        await approve(record.id, half, b.adminUser);
        vi.mocked(bkashRefund).mockResolvedValue(refundDto({ refundAmount: half }));

        const completed = await executeBkashRefund(b.adminUser, record.id, { reason: "Late cancellation" });

        expect(vi.mocked(bkashRefund).mock.calls[0][0]).toMatchObject({ paymentId: "PID1", trxId: "TRX1", amount: half });
        expect(completed.status).toBe("COMPLETED");
        expect(completed.approvedAmount).toBe(half);
        expect(completed.bkashRequest).toMatchObject({ refundAmount: half.toFixed(2) });
        expect((await getBooking(b.code)).paymentStatus).toBe("REFUNDED");
    });
});

describe("audit trail", () => {
    it("lists every record for the booking in order", async () => {
        const b = await refundPendingBooking();
        await openRefundReview(b.adminUser, b.code);
        const rows = await listRefundReviews(b.code);
        expect(rows).toHaveLength(1);
        expect(rows[0].bookingCode).toBe(b.code);
    });
});

describe("owner-approved policy on real reviews", () => {
    it("a venue cancellation (no customer request) calculates 100% — MANAGEMENT_CANCEL", async () => {
        // Paid booking cancelled by an admin with NO customer CANCEL request: the venue
        // cancelled, so the policy refunds everything actually paid.
        const b = await paidBooking();
        const manager = admin("u-admin");
        await cancelBooking(manager, b.code, "Field closed for maintenance");
        const record = await openRefundReview(admin("u-admin"), b.code);
        expect(record.calculation?.tier).toBe("MANAGEMENT_CANCEL");
        expect(record.calculation?.percent).toBe(100);
        expect(record.calculatedAmount).toBe(b.payment.amount);
        expect(record.calculation?.rule).toContain("KAZI SPORTS ARENA");
    });

    it("the stored calculation explains the amount (percent, base, hours, rule)", async () => {
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        const calc = record.calculation!;
        expect(calc.percent).toBe(100);
        expect(calc.base).toBe(record.collectedAmount);
        expect(calc.amount).toBe(Math.round((calc.base * calc.percent) / 100));
        expect(calc.slotStart).toBe(record.slotTimes?.[0]);
        expect(calc.hoursBeforeSlot).toBeGreaterThan(160); // 7 days minus a bit
        expect(record.requestedAt).toBeTruthy();
    });

    it("approving ৳0 is only valid when the policy calculated ৳0, and settles the booking", async () => {
        // Simulate the policy's 0% outcome (no-show / under-24h cancellation) by freezing a
        // calculatedAmount of 0 on the record — the pure boundary tests in
        // refund-policy.test.ts prove when the policy produces 0.
        const b = await refundPendingBooking();
        const record = await openRefundReview(b.adminUser, b.code);
        await RefundRecordModel.updateOne(
            { id: record.id },
            { calculatedAmount: 0, calculation: { percent: 0, tier: "NO_SHOW", rule: "No-show — 0% refund", base: record.collectedAmount, amount: 0, slotStart: record.slotTimes?.[0] ?? null, hoursBeforeSlot: -1 } }
        );

        const decided = await decideRefund(b.adminUser, record.id, {
            decision: "APPROVED",
            approvedAmount: 0,
            appliedRule: "No-show — 0% refund (owner-approved policy)",
        });
        expect(decided.decision).toBe("APPROVED");
        expect(decided.status).toBe("COMPLETED"); // nothing owed: no execution step needed
        expect(decided.approvedAmount).toBe(0);
        expect(bkashRefund).not.toHaveBeenCalled();
        expect((await getBooking(b.code)).paymentStatus).toBe("REFUNDED"); // settled
    });

    it("a ৳0 approval is refused when the policy calculated a real amount", async () => {
        const b = await refundPendingBooking(); // slot 7 days out → calculated 100%
        const record = await openRefundReview(b.adminUser, b.code);
        expect(record.calculatedAmount).toBeGreaterThan(0);
        await expect(
            decideRefund(b.adminUser, record.id, { decision: "APPROVED", approvedAmount: 0, appliedRule: "wrongly zero" })
        ).rejects.toThrow(/only valid when the policy calculated/);
        // The booking stays exactly where it was.
        expect((await getBooking(b.code)).paymentStatus).toBe("REFUND_PENDING");
    });
});