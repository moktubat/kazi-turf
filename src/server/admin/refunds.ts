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
import type { Payment, RefundPaymentSnapshot, RefundRecord } from "@/types/ops";
import { bkashRefund, bkashRefundStatus } from "@/server/payments/bkash";
import type { BkashCallCtx } from "@/server/payments/bkashLog";
import { calculateRefund, type RefundCalc } from "@/lib/refund-policy";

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

/**
 * The audit context frozen when a review opens (slot times, request time, money received).
 * EVERY successful payment is frozen (any provider — bKash advance, cash balance): a booking
 * can hold several successful payments (a retried advance, a cash top-up), and the bKash
 * Refund API is always called against ONE original transaction, so the record must never
 * pretend a combined amount lives on a single payment.
 */
async function refundContext(code: string, now: Date) {
    const b = plain<Booking>(await BookingModel.findOne({ bookingCode: code }).lean());
    if (!b) throw new AppError("NOT_FOUND", "Booking not found.", 404);
    if (b.paymentStatus !== "REFUND_PENDING") {
        throw new AppError("NOT_REFUNDABLE", "There is no pending refund on this booking.", 409);
    }

    const rows = await PaymentModel.find({ bookingId: b.id, status: "SUCCESS" }).lean<
        (Payment & { providerPaymentId?: string; providerTxnId?: string })[]
    >();
    const collected = rows.reduce((sum, p) => sum + p.amount, 0);
    if (rows.length === 0 || collected <= 0) {
        throw new AppError("NOT_REFUNDABLE", "No payment was received on this booking.", 409);
    }
    // Frozen per-payment snapshot (deterministic order: newest first).
    const payments: RefundPaymentSnapshot[] = rows
        .slice()
        .sort((x, y) => (y.createdAt ?? "").localeCompare(x.createdAt ?? ""))
        .map((p) => ({
            id: p.id,
            provider: p.provider,
            providerPaymentId: p.providerPaymentId ?? undefined,
            providerTxnId: p.providerTxnId ?? undefined,
            amount: p.amount,
            invoice: p.invoice ?? undefined,
        }));

    // The payment the bKash Refund API would run against: the LARGEST successful bKash
    // payment (a refund can never exceed its original transaction's amount). A booking
    // paid only in cash has none — the refund is then manual-only, by design.
    const ref = payments
        .filter((p): p is RefundPaymentSnapshot & { providerPaymentId: string; providerTxnId: string } =>
            p.provider === "BKASH" && !!p.providerPaymentId && !!p.providerTxnId
        )
        .sort((x, y) => y.amount - x.amount)[0] ?? null;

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
        payments,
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
    const { b, ref, payments, collected, requestedAt, requestedReason, customerRequested } = await refundContext(code, now);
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
        paymentId: ref?.id ?? null,
        providerPaymentId: ref?.providerPaymentId ?? null,
        providerTrxId: ref?.providerTxnId ?? null,
        // Every successful payment, frozen: the execution step may only send an amount the
        // targeted original transaction can actually carry.
        payments,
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
    try {
        await RefundRecordModel.create(record);
    } catch (e) {
        // The partial unique index (one_open_refund_review_per_booking) is the real gate:
        // two admins opening a review together race past the check above, and exactly one
        // insert wins. E11000 = the other admin just created the record.
        if ((e as { code?: number }).code === 11000) {
            throw new AppError("ALREADY_OPEN", "A refund review is already open for this booking.", 409);
        }
        throw e;
    }
    await logAudit(user, {
        action: "REFUND_REVIEW_OPENED",
        entityType: "BOOKING",
        entityId: code,
        branchId: b.branchId ?? null,
        meta: {
            collectedAmount: collected,
            requestedAt,
            paymentId: ref?.id ?? null,
            paymentCount: payments.length,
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
    // The record as it stands — every amount check below runs against the FROZEN facts,
    // not against anything the request claims.
    const current = plain<RefundRecord>(
        (await RefundRecordModel.findOne({ id: recordId }).lean()) as unknown as Record<string, unknown>
    );
    if (input.decision === "APPROVED") {
        // Hard cap: a refund can never exceed the money actually received on the booking,
        // no matter what the approving admin typed.
        if (input.approvedAmount! > (current?.collectedAmount ?? 0)) {
            throw new AppError(
                "AMOUNT_EXCEEDS_COLLECTED",
                `The approved amount cannot exceed what was actually received (৳${(current?.collectedAmount ?? 0).toFixed(2)}).`,
                400
            );
        }
        // Policy override: approving MORE than the policy calculated needs a recorded
        // reason (less is always allowed). A ৳0 approval stays governed by its own rule.
        if (
            !input.note?.trim() &&
            current?.calculation &&
            input.approvedAmount! > 0 &&
            input.approvedAmount! > (current.calculatedAmount ?? 0)
        ) {
            throw new AppError(
                "OVERRIDE_REASON_REQUIRED",
                "Approving more than the policy calculated needs a note explaining the exception.",
                400
            );
        }
    }
    // A ৳0 approval is only honest when the policy itself calculated ৳0 (e.g. cancelled
    // less than 24 hours before the slot, or a no-show): nothing is owed, so approving it
    // also settles the booking (REFUND_PENDING → REFUNDED). A positive amount can never
    // be forced down to zero this way.
    const zeroApproval =
        input.decision === "APPROVED" && input.approvedAmount === 0;
    if (zeroApproval && current && current.calculatedAmount !== 0) {
        throw new AppError(
            "INVALID_AMOUNT",
            "A ৳0 approval is only valid when the policy calculated ৳0. Enter the eligible amount.",
            400
        );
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
    // State first (the same error the atomic claim would give), then the reference: a
    // manual completion must carry a genuine reference (receipt / bank slip / merchant
    // panel number) — this is the only proof the audit trail will ever have. The route
    // schema enforces the same minimum; the service repeats it so no caller can bypass it.
    const current = await RefundRecordModel.findOne({ id: recordId }).lean<RefundRecord>();
    if (!current || current.status !== "APPROVED") {
        throw new AppError("NOT_EXECUTABLE", "Only an approved refund can be completed.", 409);
    }
    const reference = input.reference?.trim() ?? "";
    if (reference.length < 3) {
        throw new AppError("INVALID_REFERENCE", "Enter the receipt or reference of the refund you paid (at least 3 characters).", 400);
    }
    const claim = await RefundRecordModel.findOneAndUpdate(
        { id: recordId, status: "APPROVED" },
        {
            $set: {
                status: "COMPLETED",
                method: "MANUAL",
                reference,
                refundedAt: now.toISOString(),
                lastError: null,
                decisionNote: input.note ?? null,
            },
        },
        { new: true }
    ).lean<RefundRecord>();
    if (!claim) throw new AppError("NOT_EXECUTABLE", "Only an approved refund can be completed.", 409);

    // Same guarded transition every refund completion uses: booking goes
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
    // A bKash refund can never exceed the ORIGINAL transaction it is issued against. A
    // booking may hold several successful payments (a retried advance, a cash balance):
    // the approved amount is checked against the money actually received at approval time,
    // and here against the single payment this refund targets — a combined amount is never
    // silently sent against one payment. Anything above it must be refunded manually.
    const target = (current.payments ?? []).find((p) => p.id === current.paymentId && p.provider === "BKASH");
    const targetCap = target?.amount ?? Number.POSITIVE_INFINITY; // legacy records without the snapshot: no new cap
    if ((current.approvedAmount ?? 0) > targetCap) {
        throw new AppError(
            "AMOUNT_EXCEEDS_PAYMENT",
            `The approved ৳${(current.approvedAmount ?? 0).toFixed(2)} exceeds this bKash payment (৳${targetCap.toFixed(2)}). Refund the rest manually.`,
            409
        );
    }
    // Double-refund guard: the money must still be pending on the booking. A booking that
    // is already REFUNDED has had its refund completed — never fire a second one at bKash.
    const bookingNow = await BookingModel.findOne({ id: current.bookingId }, { paymentStatus: 1 }).lean<{ paymentStatus?: string }>();
    if (bookingNow?.paymentStatus !== "REFUND_PENDING") {
        throw new AppError(
            "BOOKING_NOT_REFUNDABLE",
            "This booking no longer has a refund pending — the money has already been returned or the state changed.",
            409
        );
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
            // The provider-verified amount is kept next to the approved one: a mismatch
            // between what bKash says it refunded and what was approved is visible later.
            meta: {
                recordId,
                amount: current.approvedAmount ?? null,
                refundTrxId: outcome.refundTrxId ?? null,
                refundAmount: outcome.refundAmount ?? null,
                originalTrxAmount: outcome.originalTrxAmount ?? null,
            },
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
    if (!current.providerPaymentId || !current.providerTrxId) {
        // Never send an undefined/garbage provider id to the status API: without the real
        // bKash references there is nothing to check (manual-only record or legacy data).
        throw new AppError("NOT_EXECUTABLE", "The bKash payment/trx references are missing on this record.", 409);
    }
    const outcome = await bkashRefundStatus(current.providerPaymentId, current.providerTrxId, await refundLogCtx(current));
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
            meta: {
                recordId,
                amount: current.approvedAmount ?? null,
                refundTrxId: outcome.refundTrxId ?? null,
                refundAmount: outcome.refundAmount ?? null,
                via: "status-check",
            },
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