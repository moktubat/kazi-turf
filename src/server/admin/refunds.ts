// Refund audit workflow for bKash advance payments. KAZI SPORTS ARENA refunds MANUALLY:
// nothing here ever calls bKash on its own. The only path to the bKash Refund API is
// `executeRefund` with action "BKASH_API", called from a Super-Admin-only route after an
// explicit review has been approved — and the record keeps the real request/response.
//
// The eligible amount comes from the OWNER-APPROVED policy in src/lib/refund-policy.ts
// (100% at 48+ hours, 50% at 24–48 hours, 0% under 24 hours / no-show, 100% when the
// venue cancels), applied to the money ACTUALLY RECEIVED — never to unpaid balances.
// The full calculation context is frozen on the record so the amount can always be
// explained later without recomputing it.
import "server-only";
import { randomUUID } from "crypto";
import { BookingModel, ChangeRequestModel, PaymentModel, RefundRecordModel } from "@/models";
import type { ServerUser } from "@/server/auth/session";
import { assertSuperAdmin } from "@/server/admin/access";
import { logAudit } from "@/server/audit";
import { plain } from "@/server/db/util";
import { AppError } from "@/server/http";
import type { Booking } from "@/types/booking";
import type { Payment, RefundRecord } from "@/types/ops";
import { bkashRefund, bkashRefundStatus } from "@/server/payments/bkash";
import type { BkashCallCtx } from "@/server/payments/bkashLog";
import { calculateRefund, type RefundCalc } from "@/lib/refund-policy";

const REFUNDABLE = new Set(["REFUND_PENDING", "REFUNDED"]);
const sku = (code: string) => `KAZI-${code}`;

/**
 * Log context for the refund / refund-status API calls: the SAME correlation id as the original
 * payment attempt (our Payment UUID, used by start.ts / settle.ts), plus its invoice and bKash
 * paymentID — so the Super-Admin export by correlationId, invoice or paymentId shows the
 * refund next to the grant/create/execute of the transaction it refunds. Logging only.
 */
async function refundLogCtx(r: RefundRecord): Promise<BkashCallCtx> {
    const original = r.paymentId
        ? await PaymentModel.findOne({ id: r.paymentId }, { invoice: 1 }).lean<{ invoice?: string }>()
        : null;
    return {
        correlationId: r.paymentId ?? undefined,
        bookingRef: r.bookingCode,
        invoice: original?.invoice ?? undefined,
        paymentId: r.providerPaymentId ?? undefined,
    };
}

/** The audit context frozen when a review opens (slot times, request time, money received). */
async function refundContext(code: string, now: Date) {
    const b = plain<Booking>(await BookingModel.findOne({ bookingCode: code }).lean());
    if (!b) throw new AppError("NOT_FOUND", "Booking not found.", 404);
    if (!REFUNDABLE.has(b.paymentStatus)) {
        throw new AppError("NOT_REFUNDABLE", "There is no pending refund on this booking.", 409);
    }

    const payments = await PaymentModel.find({ bookingId: b.id, provider: "BKASH", status: "SUCCESS" }).lean<
        (Payment & { providerPaymentId?: string; providerTrxId?: string })[]
    >();
    const collected = payments.reduce((sum, p) => sum + p.amount, 0);
    if (payments.length === 0 || collected <= 0) {
        throw new AppError("NOT_REFUNDABLE", "No bKash payment was received on this booking.", 409);
    }
    const ref = payments[0];

    // The customer's request timestamp: their latest CANCEL change request (cancelBooking
    // marks it HANDLED, so the status is not filtered), else the admin cancellation.
    const open = await ChangeRequestModel.findOne({ bookingCode: code, kind: "CANCEL" })
        .sort({ createdAt: -1 })
        .lean<{ reason?: string; createdAt: string }>();
    const requestedAt = open?.createdAt ?? b.cancelledAt ?? now.toISOString();

    // No customer CANCEL request means the venue cancelled (maintenance, safety, error):
    // the owner-approved policy refunds 100% of what was actually paid.
    return {
        b,
        ref,
        collected,
        requestedAt,
        requestedReason: open?.reason ?? b.cancelReason ?? undefined,
        customerRequested: !!open,
    };
}

/**
 * Eligible refund amount under the OWNER-APPROVED policy (src/lib/refund-policy.ts:
 * 100% at 48+ hours, 50% at 24–48 hours, 0% under 24 hours / no-show, 100% when the
 * venue cancels), applied to the money ACTUALLY RECEIVED. Returns the full calculation
 * so it can be frozen on the audit record, or null when the facts cannot be interpreted —
 * then the admin decides manually and records the rule they applied.
 */
export function calculateEligibleRefund(ctx: {
    slotStarts: string[];
    requestedAt: string;
    collectedAmount: number;
    managementCancelled?: boolean;
    noShow?: boolean;
}): RefundCalc | null {
    return calculateRefund(ctx);
}

/** Open a refund review (audit record) for a booking whose money must go back. */
export async function openRefundReview(user: ServerUser, code: string, now: Date = new Date()): Promise<RefundRecord> {
    assertSuperAdmin(user);
    const existing = await RefundRecordModel.findOne({
        bookingCode: code,
        status: { $in: ["PENDING", "APPROVED", "PROCESSING"] },
    }).lean();
    if (existing) throw new AppError("ALREADY_OPEN", "A refund review is already open for this booking.", 409);

    const { b, ref, collected, requestedAt, requestedReason, customerRequested } = await refundContext(code, now);
    // The owner-approved policy decides the eligible amount from the frozen facts. A
    // booking cancelled without a customer CANCEL request is a venue cancellation (100%).
    const calculation = calculateEligibleRefund({
        slotStarts: (b.cellStarts ?? []).map(String),
        requestedAt,
        collectedAmount: collected,
        managementCancelled: !customerRequested,
    });
    const record = {
        id: randomUUID(),
        bookingId: b.id,
        bookingCode: b.bookingCode,
        branchId: b.branchId ?? null,
        paymentId: ref.id,
        providerPaymentId: ref.providerPaymentId ?? null,
        providerTrxId: ref.providerTxnId ?? null,
        slotTimes: (b.cellStarts ?? []).map(String),
        requestedAt,
        requestedReason: requestedReason ?? null,
        collectedAmount: collected,
        calculatedAmount: calculation ? calculation.amount : null,
        calculation: calculation ?? null,
        decision: "PENDING" as const,
        status: "PENDING" as const,
        createdAt: now.toISOString(),
    };
    await RefundRecordModel.create(record);
    await logAudit(user, {
        action: "REFUND_REVIEW_OPENED",
        entityType: "BOOKING",
        entityId: code,
        branchId: b.branchId ?? null,
        meta: {
            collectedAmount: collected,
            requestedAt,
            paymentId: ref.id,
            calculatedAmount: calculation ? calculation.amount : null,
            rule: calculation?.rule ?? null,
        },
    });
    return plain<RefundRecord>(record as unknown as Record<string, unknown>);
}

export async function listRefundReviews(code: string): Promise<RefundRecord[]> {
    const rows = await RefundRecordModel.find({ bookingCode: code }).sort({ createdAt: -1, _id: -1 }).lean();
    return rows.map((r) => plain<RefundRecord>(r));
}

/** Approve (with an explicit amount + the applied rule) or reject. Never moves money. */
export async function decideRefund(
    user: ServerUser,
    recordId: string,
    input: { decision: "APPROVED" | "REJECTED"; approvedAmount?: number; appliedRule?: string; note?: string },
    now: Date = new Date()
): Promise<RefundRecord> {
    assertSuperAdmin(user);
    if (input.decision === "APPROVED") {
        if (typeof input.approvedAmount !== "number" || !(input.approvedAmount >= 0)) {
            throw new AppError("INVALID_AMOUNT", "An approved refund needs an amount (৳0 only when the policy calculated ৳0).", 400);
        }
        if (!input.appliedRule?.trim()) {
            throw new AppError("RULE_REQUIRED", "Record the refund rule that was applied.", 400);
        }
    }
    // A ৳0 approval is only honest when the policy itself calculated ৳0 (e.g. cancelled
    // less than 24 hours before the slot, or a no-show): nothing is owed, so approving it
    // also settles the booking (REFUND_PENDING → REFUNDED). A positive amount can never
    // be forced down to zero this way.
    const zeroApproval =
        input.decision === "APPROVED" && input.approvedAmount === 0;
    if (zeroApproval) {
        const current = plain<RefundRecord>(
            (await RefundRecordModel.findOne({ id: recordId }).lean()) as unknown as Record<string, unknown>
        );
        if (current && current.calculatedAmount !== 0) {
            throw new AppError(
                "INVALID_AMOUNT",
                "A ৳0 approval is only valid when the policy calculated ৳0. Enter the eligible amount.",
                400
            );
        }
    }
    const claim = await RefundRecordModel.findOneAndUpdate(
        { id: recordId, decision: "PENDING" },
        {
            $set: {
                decision: input.decision,
                status: input.decision === "APPROVED" ? (zeroApproval ? "COMPLETED" : "APPROVED") : "REJECTED",
                approvedAmount: input.decision === "APPROVED" ? input.approvedAmount : null,
                appliedRule: input.decision === "APPROVED" ? input.appliedRule!.trim() : null,
                decisionNote: input.note ?? null,
                decidedBy: user.id,
                decidedAt: now.toISOString(),
            },
        },
        { new: true }
    ).lean<RefundRecord>();
    if (!claim) throw new AppError("NOT_DECIDABLE", "This refund review was already decided.", 409);

    if (zeroApproval) {
        // Nothing is owed: settle the booking exactly like the other refund completions do.
        await BookingModel.updateOne({ id: claim.bookingId, paymentStatus: "REFUND_PENDING" }, { $set: { paymentStatus: "REFUNDED" } });
    }
    await logAudit(user, {
        action: input.decision === "APPROVED" ? "REFUND_APPROVED" : "REFUND_REJECTED",
        entityType: "BOOKING",
        entityId: claim.bookingCode,
        branchId: claim.branchId ?? null,
        meta: {
            recordId,
            amount: input.approvedAmount ?? null,
            rule: input.appliedRule ?? null,
            ...(zeroApproval ? { zero: true, note: "Nothing owed under the approved policy; booking settled." } : {}),
            note: input.note ?? null,
        },
    });
    return plain<RefundRecord>(claim);
}

/** Record a refund the venue paid by hand (cash/bank/merchant panel). */
export async function completeManualRefund(
    user: ServerUser,
    recordId: string,
    input: { reference: string; note?: string },
    now: Date = new Date()
): Promise<RefundRecord> {
    assertSuperAdmin(user);
    const claim = await RefundRecordModel.findOneAndUpdate(
        { id: recordId, status: "APPROVED" },
        {
            $set: {
                status: "COMPLETED",
                method: "MANUAL",
                reference: input.reference.trim(),
                refundedAt: now.toISOString(),
                lastError: null,
                decisionNote: input.note ?? null,
            },
        },
        { new: true }
    ).lean<RefundRecord>();
    if (!claim) throw new AppError("NOT_EXECUTABLE", "Only an approved refund can be completed.", 409);

    // Same guarded transition the existing recordRefund route makes: booking goes
    // REFUND_PENDING -> REFUNDED, or already is (that path stays compatible).
    await BookingModel.updateOne({ id: claim.bookingId, paymentStatus: "REFUND_PENDING" }, { $set: { paymentStatus: "REFUNDED" } });
    await logAudit(user, {
        action: "REFUND_COMPLETED_MANUAL",
        entityType: "BOOKING",
        entityId: claim.bookingCode,
        branchId: claim.branchId ?? null,
        meta: { recordId, amount: claim.approvedAmount ?? null, reference: claim.reference ?? null },
    });
    return plain<RefundRecord>(claim);
}

/**
 * THE ONLY bKash Refund API path. Super-Admin-only, always an explicit action, always on an
 * already-approved record. Claims the record atomically (APPROVED/FAILED -> PROCESSING) so a
 * double tap or two admins cannot fire two refunds; the API result decides the final state.
 */
export async function executeBkashRefund(
    user: ServerUser,
    recordId: string,
    input: { reason: string; note?: string },
    now: Date = new Date()
): Promise<RefundRecord> {
    assertSuperAdmin(user);
    const current = plain<RefundRecord>(
        (await RefundRecordModel.findOne({ id: recordId }).lean()) as unknown as Record<string, unknown>
    );
    if (!current) throw new AppError("NOT_FOUND", "Refund review not found.", 404);
    if (current.decision !== "APPROVED" || !((current.approvedAmount ?? 0) > 0)) {
        throw new AppError("NOT_EXECUTABLE", "Approve the refund review before triggering the bKash refund.", 409);
    }
    if (!current.providerPaymentId || !current.providerTrxId) {
        throw new AppError("NOT_EXECUTABLE", "The bKash payment/trx references are missing on this record.", 409);
    }

    // Resolved BEFORE the claim: a failing lookup must never leave the record in PROCESSING.
    const logCtx = await refundLogCtx(current);

    const claimed = await RefundRecordModel.findOneAndUpdate(
        { id: recordId, status: { $in: ["APPROVED", "FAILED"] } },
        { $set: { status: "PROCESSING", method: "BKASH_API", lastError: null } },
        { new: true }
    ).lean<RefundRecord>();
    if (!claimed) throw new AppError("NOT_EXECUTABLE", "This refund is not in a state that can be triggered.", 409);

    const request = {
        paymentId: current.providerPaymentId,
        trxId: current.providerTrxId,
        refundAmount: (current.approvedAmount ?? 0).toFixed(2),
        reason: input.reason.trim(),
        sku: sku(current.bookingCode),
    };

    let outcome: Awaited<ReturnType<typeof bkashRefund>>;
    try {
        outcome = await bkashRefund({
            paymentId: request.paymentId,
            trxId: request.trxId,
            amount: current.approvedAmount ?? 0,
            reason: request.reason,
            sku: request.sku,
        }, logCtx);
    } catch (e) {
        const message = e instanceof Error ? e.message : "bKash refund call failed";
        // Network/transport failure: outcome unknown. Stays PROCESSING — check with the
        // refund-status action instead of re-triggering (which could double-refund).
        await RefundRecordModel.updateOne(
            { id: recordId, status: "PROCESSING" },
            { $set: { bkashRequest: request, lastError: message } }
        );
        await logAudit(user, {
            action: "REFUND_BKASH_UNKNOWN",
            entityType: "BOOKING",
            entityId: current.bookingCode,
            branchId: current.branchId ?? null,
            meta: { recordId, error: message },
        });
        throw new AppError("REFUND_UNKNOWN", "bKash did not answer. Check the refund status before retrying.", 502);
    }

    if (outcome.state === "COMPLETED") {
        const done = await RefundRecordModel.findOneAndUpdate(
            { id: recordId, status: "PROCESSING" },
            {
                $set: {
                    status: "COMPLETED",
                    method: "BKASH_API",
                    reference: outcome.refundTrxId ?? null,
                    refundedAt: outcome.completedTime ?? now.toISOString(),
                    bkashRequest: request,
                    bkashResponse: outcome as unknown as Record<string, unknown>,
                    lastError: null,
                },
            },
            { new: true }
        ).lean<RefundRecord>();
        await BookingModel.updateOne({ id: current.bookingId, paymentStatus: "REFUND_PENDING" }, { $set: { paymentStatus: "REFUNDED" } });
        await logAudit(user, {
            action: "REFUND_COMPLETED_BKASH",
            entityType: "BOOKING",
            entityId: current.bookingCode,
            branchId: current.branchId ?? null,
            meta: { recordId, amount: current.approvedAmount ?? null, refundTrxId: outcome.refundTrxId ?? null },
        });
        return plain<RefundRecord>(done ?? claimed);
    }

    if (outcome.state === "FAILED") {
        const failed = await RefundRecordModel.findOneAndUpdate(
            { id: recordId, status: "PROCESSING" },
            {
                $set: {
                    status: "FAILED",
                    bkashRequest: request,
                    bkashResponse: outcome as unknown as Record<string, unknown>,
                    lastError: outcome.message ?? "bKash rejected the refund",
                },
            },
            { new: true }
        ).lean<RefundRecord>();
        await logAudit(user, {
            action: "REFUND_BKASH_FAILED",
            entityType: "BOOKING",
            entityId: current.bookingCode,
            branchId: current.branchId ?? null,
            meta: { recordId, error: outcome.message ?? null, code: outcome.code ?? null },
        });
        return plain<RefundRecord>(failed ?? claimed);
    }

    // UNKNOWN: leave PROCESSING; `refreshBkashRefundStatus` resolves it.
    await RefundRecordModel.updateOne(
        { id: recordId, status: "PROCESSING" },
        { $set: { bkashRequest: request, bkashResponse: outcome as unknown as Record<string, unknown> } }
    );
    return plain<RefundRecord>(claimed);
}

/** Resolve a PROCESSING (unknown-outcome) refund by asking bKash — never re-attempts the refund. */
export async function refreshBkashRefundStatus(
    user: ServerUser,
    recordId: string,
    now: Date = new Date()
): Promise<RefundRecord> {
    assertSuperAdmin(user);
    const current = plain<RefundRecord>(
        (await RefundRecordModel.findOne({ id: recordId }).lean()) as unknown as Record<string, unknown>
    );
    if (!current) throw new AppError("NOT_FOUND", "Refund review not found.", 404);
    if (current.status !== "PROCESSING") {
        throw new AppError("NOT_PENDING", "Only a refund in PROCESSING has a status to check.", 409);
    }
    const outcome = await bkashRefundStatus(current.providerPaymentId!, current.providerTrxId!, await refundLogCtx(current));
    if (outcome.state === "COMPLETED") {
        const done = await RefundRecordModel.findOneAndUpdate(
            { id: recordId, status: "PROCESSING" },
            {
                $set: {
                    status: "COMPLETED",
                    method: "BKASH_API",
                    reference: outcome.refundTrxId ?? current.reference ?? null,
                    refundedAt: outcome.completedTime ?? now.toISOString(),
                    bkashResponse: outcome as unknown as Record<string, unknown>,
                    lastError: null,
                },
            },
            { new: true }
        ).lean<RefundRecord>();
        await BookingModel.updateOne({ id: current.bookingId, paymentStatus: "REFUND_PENDING" }, { $set: { paymentStatus: "REFUNDED" } });
        await logAudit(user, {
            action: "REFUND_COMPLETED_BKASH",
            entityType: "BOOKING",
            entityId: current.bookingCode,
            branchId: current.branchId ?? null,
            meta: { recordId, amount: current.approvedAmount ?? null, refundTrxId: outcome.refundTrxId ?? null, via: "status-check" },
        });
        return plain<RefundRecord>(done ?? current);
    }
    const state =
        outcome.state === "FAILED"
            ? "FAILED"
            : "PROCESSING"; // still unknown: stays for the next check
    const updated = await RefundRecordModel.findOneAndUpdate(
        { id: recordId, status: "PROCESSING" },
        {
            $set: {
                ...(state === "FAILED" ? { status: "FAILED" } : {}),
                bkashResponse: outcome as unknown as Record<string, unknown>,
                lastError: state === "FAILED" ? outcome.message ?? "bKash reported the refund as failed" : current.lastError,
            },
        },
        { new: true }
    ).lean<RefundRecord>();
    if (state === "FAILED") {
        await logAudit(user, {
            action: "REFUND_BKASH_FAILED",
            entityType: "BOOKING",
            entityId: current.bookingCode,
            branchId: current.branchId ?? null,
            meta: { recordId, via: "status-check", error: outcome.message ?? null },
        });
    }
    return plain<RefundRecord>(updated ?? current);
}