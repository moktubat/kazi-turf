// Mongoose models (spec §11). Ids are string UUIDs in an `id` field so existing types and DTOs stay the same.
// Timestamps are ISO strings (UTC). No server-only import: scripts and tests load this too.
/* eslint-disable @typescript-eslint/no-explicit-any */
import mongoose, { Schema, type Model } from "mongoose";

const opts = { versionKey: false, minimize: false } as const;
const reg = (name: string, schema: Schema): Model<any> =>
    (mongoose.models[name] as Model<any>) ?? mongoose.model(name, schema);

const id = { type: String, required: true, unique: true };

/* ---------- users and sessions ---------- */
const user = new Schema(
    {
        id,
        name: { type: String, required: true },
        email: { type: String, default: null },
        phone: { type: String, required: true, unique: true },
        passwordHash: { type: String, required: true },
        role: { type: String, enum: ["CUSTOMER", "STAFF", "SUPER_ADMIN"], required: true },
        branchIds: [String],
        permissions: [String],
        status: { type: String, enum: ["ACTIVE", "DISABLED"], default: "ACTIVE" },
        createdAt: String,
        phoneVerified: { type: Boolean, default: false },
        // True only after the CURRENT email was confirmed with a code. Older accounts have no
        // value (= not verified) and keep logging in exactly as before.
        emailVerified: { type: Boolean, default: false },
    },
    opts
);
user.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: "string" } } });

const session = new Schema(
    {
        keyHash: { type: String, required: true, unique: true },
        userId: { type: String, required: true, index: true },
        expiresAt: { type: Date, required: true },
        createdAt: Date,
    },
    opts
);
session.index({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // housekeeping only: reads also check expiry

/* ---------- booking domain ---------- */
const booking = new Schema(
    {
        id,
        bookingCode: { type: String, required: true, unique: true },
        customerId: { type: String, required: true },
        customerName: String,
        phone: String,
        branchId: { type: String, required: true },
        pitchId: { type: String, required: true },
        date: { type: String, required: true },
        startAt: { type: String, required: true },
        endAt: { type: String, required: true },
        cellStarts: [String],
        slotCount: Number,
        bookingStatus: { type: String, required: true },
        paymentStatus: { type: String, required: true },
        subtotal: Number,
        // Price before any date-range discount/surcharge — lets the summary show
        // "৳3,500 → ৳2,700". Old bookings may not have it; toDto falls back to subtotal.
        originalSubtotal: Number,
        vatAmount: Number,
        // Walk-in counter discount (taka off the subtotal, before VAT). Absent on older
        // bookings, which read as no discount; total is always the net payable amount.
        // Staff can also add or change it later from the booking panel.
        discountAmount: { type: Number, default: 0 },
        discountType: { type: String, enum: ["FIXED", "PERCENT", null], default: null },
        discountValue: { type: Number, default: null },
        // Additional charge (taka ADDED to the subtotal before VAT, e.g. drinks or
        // damage) — added by staff on a walk-in or later from the booking panel.
        // Absent on older bookings, which read as no charge; total is always the net
        // payable amount.
        additionalChargeAmount: { type: Number, default: 0 },
        additionalChargeReason: { type: String, default: null },
        total: Number,
        advanceAmount: Number,
        balanceAmount: Number,
        advancePercentSnapshot: Number,
        // Set only when the sport used a fixed-amount advance (absent = percentage,
        // which includes every booking made before fixed amounts existed).
        advanceTypeSnapshot: { type: String, enum: ["PERCENT", "FIXED"], required: false },
        advanceFixedSnapshot: { type: Number, required: false },
        vatRatePercentSnapshot: { type: Number, default: null },
        source: { type: String, enum: ["online", "counter"], required: true },
        holdExpiresAt: String,
        createdAt: String,
        createdFromIp: { type: String, default: null }, // for IP-based abuse caps
        checkedInAt: String,
        // Set when a check-in is undone. Checking such a booking in again is a re-check-in:
        // Super Admin only, with a reason (the same rule as checking in twice).
        checkInUndoneAt: { type: String, default: null },
        cancelledAt: String,
        cancelReason: String,
        note: { type: String, default: null }, // staff note from the walk-in form
    },
    opts
);
booking.index({ branchId: 1, date: 1 });
booking.index({ pitchId: 1, startAt: 1 });
booking.index({ customerId: 1, startAt: -1 });
booking.index({ bookingStatus: 1, paymentStatus: 1 });
booking.index({ bookingStatus: 1, holdExpiresAt: 1 });
booking.index({ createdFromIp: 1, createdAt: -1 });
// Admin Bookings list / CSV: newest first with a limit, bookingCode as the page tie-breaker.
// Without it every load read and sorted ALL bookings in memory (4,680 read to return 100 in
// the audit benchmark).
booking.index({ startAt: -1, bookingCode: -1 });

const slotClaim = new Schema(
    {
        pitchId: { type: String, required: true },
        cellStart: { type: String, required: true },
        state: { type: String, enum: ["HELD", "BOOKED", "MAINTENANCE"], required: true },
        bookingId: String,
        reason: String,
        expiresAt: String,
    },
    opts
);
// Two claims can never exist for the same pitch and cell. This is the double-booking guard.
slotClaim.index({ pitchId: 1, cellStart: 1 }, { unique: true });
slotClaim.index({ bookingId: 1 });
slotClaim.index({ expiresAt: 1 });

const payment = new Schema(
    {
        id,
        bookingId: { type: String, required: true, index: true },
        provider: { type: String, enum: ["BKASH", "CASH"], required: true },
        kind: { type: String, enum: ["ADVANCE", "BALANCE"], required: true },
        providerPaymentId: { type: String, index: true },
        providerTxnId: String,
        invoice: String,
        amount: { type: Number, required: true },
        currency: { type: String, default: "BDT" },
        status: { type: String, enum: ["PENDING", "SUCCESS", "FAILED", "VOIDED"], required: true },
        failureReason: String,
        // Set when staff reverse a recorded cash payment (status VOIDED): who, when and why.
        voidedAt: String,
        voidedBy: String,
        voidReason: String,
        anomaly: String,
        verifiedAt: String,
        receivedBy: String,
        createdAt: String,
    },
    opts
);
payment.index({ providerTxnId: 1 }, { unique: true, partialFilterExpression: { providerTxnId: { $type: "string" } } });
payment.index({ provider: 1, status: 1, createdAt: 1 });
// Insights (collected by verifiedAt, pending) and the Staff Desk's cash-today total filter by
// status + verifiedAt without a provider prefix: without this they scanned every payment.
payment.index({ status: 1, verifiedAt: 1 });

// Refund audit trail. Refunds are executed MANUALLY by the venue; a bKash API refund happens
// only when a Super Admin explicitly triggers it (no automatic refunds anywhere). The record
// freezes the facts needed for the audit: the original slots, when the customer asked, the
// amounts, the rule the admin applied, the decision, and how the money actually moved.
const refundRecord = new Schema(
    {
        id,
        bookingId: { type: String, required: true, index: true },
        bookingCode: { type: String, required: true, index: true },
        branchId: String,
        // Frozen snapshot of what the refund is against (our Payment row + bKash references).
        paymentId: String,
        providerPaymentId: String, // bKash paymentID
        providerTrxId: String, // bKash original trxID (required by the refund API)
        // Every successful payment on the booking, frozen when the review opened: the bKash
        // Refund API is always called against ONE original transaction, so a booking with
        // several successful payments needs the whole picture (see RefundPaymentSnapshot).
        payments: Schema.Types.Mixed,
        // Original slot start times of the booking (UTC ISO), copied at review time.
        slotTimes: [String],
        // When the refund request arrived (the customer's CANCEL change request, else the cancellation).
        requestedAt: String,
        requestedReason: String, // customer's words, if any
        collectedAmount: Number, // bKash advance actually received (SUCCESS payments)
        // Amount derived from the OWNER-APPROVED policy (src/lib/refund-policy.ts): 100% at
        // 48+ hours, 50% at 24–48 hours, 0% under 24 hours / no-show, 100% when the venue
        // cancels. Null only when the frozen facts cannot be interpreted — then an admin
        // decides manually and records the rule they applied.
        calculatedAmount: { type: Number, default: null },
        // The full calculation context (percent, tier, rule, base, slot start, hours before
        // slot) so any amount can be explained later without recomputing it.
        calculation: Schema.Types.Mixed,
        appliedRule: String, // the rule the admin applied to reach the approved amount
        decision: { type: String, enum: ["PENDING", "APPROVED", "REJECTED"], default: "PENDING", index: true },
        decisionNote: String, // admin's reason for the decision
        decidedBy: String,
        decidedAt: String,
        approvedAmount: Number,
        // How the money actually moved: MANUAL (cash/bank/panel — always an option) or BKASH_API
        // (only after an explicit Super-Admin trigger; the request/response are stored below).
        method: { type: String, enum: ["MANUAL", "BKASH_API"] },
        refundedAt: String, // actual refund date/time
        reference: String, // manual receipt/reference or the bKash refundTrxId
        status: { type: String, enum: ["PENDING", "APPROVED", "REJECTED", "PROCESSING", "COMPLETED", "FAILED"], required: true },
        // The real bKash refund API exchange, stored for audit (tokens never appear here — the
        // token lives in headers only, and headers are never persisted).
        bkashRequest: Schema.Types.Mixed,
        bkashResponse: Schema.Types.Mixed,
        lastError: String, // last failure, when a bKash refund attempt did not go through
        createdAt: String, // when the review was opened
    },
    opts
);
refundRecord.index({ bookingCode: 1, decision: 1 });
// At most ONE open review (PENDING / APPROVED / PROCESSING) per booking, enforced by the
// database so two Super Admins opening a review together cannot create two records (the
// app-level pre-check alone is check-then-insert). Completed / rejected reviews do not
// block later history: the partial filter only covers the open statuses. Created by the
// regular startup createIndexes() like every other index here — no data migration needed.
refundRecord.index(
    { bookingCode: 1 },
    {
        unique: true,
        name: "one_open_refund_review_per_booking",
        partialFilterExpression: { status: { $in: ["PENDING", "APPROVED", "PROCESSING"] } },
    }
);

const checkIn = new Schema(
    {
        id,
        bookingId: { type: String, required: true, index: true },
        checkedInAt: String,
        checkedInBy: String,
        result: { type: String, enum: ["OK", "OVERRIDE"] },
        balanceCollected: Number,
        // Why staff checked in outside the normal rules; null when no reason was given.
        reason: { type: String, default: null },
        // Set when staff undid this check-in (the booking went back to Booked). The record
        // is kept — not deleted — so the audit trail stays complete.
        undoneAt: { type: String, default: null },
        undoneBy: { type: String, default: null },
    },
    opts
);

const auditLog = new Schema(
    {
        id,
        actorId: String,
        actorName: String,
        action: { type: String, required: true },
        entityType: String,
        entityId: String,
        branchId: { type: String, default: null },
        meta: { type: Schema.Types.Mixed, default: {} },
        at: { type: String, required: true },
        // Real Date twin of `at`, required for the TTL below: Mongo deletes each
        // document 30 days after createdAt, i.e. 30 days after the entry was written.
        createdAt: { type: Date, default: null },
    },
    opts
);
auditLog.index({ at: -1 });
auditLog.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 86_400 });
auditLog.index({ entityType: 1, entityId: 1, at: -1 });
auditLog.index({ branchId: 1, at: -1 });

const inquiry = new Schema(
    {
        id,
        name: String,
        contact: String,
        message: String,
        firstName: { type: String, default: null },
        lastName: { type: String, default: null },
        email: { type: String, default: null },
        phone: { type: String, default: null },
        sport: { type: String, default: null },
        subject: { type: String, default: null },
        body: { type: String, default: null },
        status: { type: String, default: "NEW" },
        createdAt: String,
        expiresAt: { type: Date, required: true }, // 365 days after createdAt
    },
    opts
);
inquiry.index({ status: 1, createdAt: -1 });
// TTL: MongoDB auto-deletes documents where expiresAt <= now.
inquiry.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });


const changeRequest = new Schema(
    {
        id,
        bookingCode: { type: String, required: true, index: true },
        customerId: String,
        kind: { type: String, enum: ["CANCEL", "RESCHEDULE"] },
        reason: String,
        status: { type: String, enum: ["OPEN", "HANDLED"], default: "OPEN" },
        createdAt: String,
    },
    opts
);

// Editable Setup values (branches, pitches, rates, policies). Wired up in Batch 9.
const config = new Schema(
    {
        key: { type: String, required: true, unique: true },
        value: Schema.Types.Mixed,
        updatedAt: String,
        version: { type: Number, default: 0 },
    },
    opts
);

// Email verification codes (registration and email change). The code itself is never
// stored: only an HMAC bound to the record id. Records are kept for a day after creation
// (purgeAt) so the per-email and per-IP send limits survive across server instances;
// whether a code still works is decided by expiresAt / consumedAt / supersededAt.
const emailOtp = new Schema(
    {
        id,
        email: { type: String, required: true },
        purpose: { type: String, enum: ["REGISTER", "EMAIL_CHANGE"], required: true },
        userId: { type: String, default: null }, // EMAIL_CHANGE: the account asking
        codeHash: { type: String, required: true },
        attempts: { type: Number, default: 0 },
        expiresAt: { type: Date, required: true },
        consumedAt: { type: Date, default: null },
        supersededAt: { type: Date, default: null },
        ipHash: { type: String, default: null },
        createdAt: { type: Date, required: true },
        purgeAt: { type: Date, required: true },
    },
    opts
);
emailOtp.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });
emailOtp.index({ email: 1, purpose: 1, createdAt: -1 });
emailOtp.index({ ipHash: 1, createdAt: -1 });

const resetToken = new Schema(
    {
        id,
        userId: { type: String, required: true, index: true },
        tokenHash: { type: String, required: true, unique: true },
        expiresAt: { type: Date, required: true },
        usedAt: { type: Date, default: null },
        createdAt: Date,
    },
    opts
);
resetToken.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const UserModel = reg("User", user);
export const SessionModel = reg("Session", session);
export const BookingModel = reg("Booking", booking);
export const SlotClaimModel = reg("SlotClaim", slotClaim);
export const PaymentModel = reg("Payment", payment);
export const RefundRecordModel = reg("RefundRecord", refundRecord);
export const CheckInModel = reg("CheckIn", checkIn);
export const AuditLogModel = reg("AuditLog", auditLog);
export const InquiryModel = reg("Inquiry", inquiry);
export const ChangeRequestModel = reg("ChangeRequest", changeRequest);
export const ConfigModel = reg("Config", config);
export const BranchModel = reg(
    "Branch",
    new Schema(
        {
            id,
            name: { type: String, required: true },
            status: { type: String, default: "ACTIVE" },
        },
        opts
    )
);

export const PitchModel = reg(
    "Pitch",
    new Schema(
        {
            id,
            branchId: String,
            name: String,
            sport: String,
            status: { type: String, default: "ACTIVE" },
        },
        opts
    )
);

// Shared (cross-instance) rate-limit counters for the auth endpoints: one document per key
// per fixed window. TTL removes a window's counter once the window is over.
const rateLimit = new Schema(
    {
        _id: { type: String, required: true }, // `${key}|${windowStart}`
        key: { type: String, required: true },
        count: { type: Number, default: 0 },
        expiresAt: { type: Date, required: true },
    },
    { versionKey: false }
);
rateLimit.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
rateLimit.index({ key: 1 });
export const RateLimitModel = reg("RateLimit", rateLimit);

export const allModels = () => Object.values(mongoose.models);
export const EmailOtpModel = reg("EmailOtp", emailOtp);
export const ResetTokenModel = reg("ResetToken", resetToken);

/* ---------- bKash API log (QC handover) ----------
   One document per bKash API RESPONSE (and per transport error): grant token, create,
   execute, query, refresh and refunds. Bodies are SANITIZED before persistence (tokens,
   credentials — see bkashLog.ts maskPayload); correlationId ties the calls of one payment
   attempt together. Read by the Super-Admin-only /api/admin/bkash-logs export. */
const bkashApiLog = new Schema(
    {
        id,
        correlationId: { type: String, required: true, index: true },
        operation: { type: String, required: true }, // API path, e.g. /tokenized-checkout/payment/create
        provider: { type: String, enum: ["BKASH"], required: true },
        event: { type: String, enum: ["response", "error"], required: true },
        ok: { type: Boolean, required: true }, // 2xx response (false for transport errors / non-2xx)
        httpStatus: Number, // undefined for transport errors (fetch threw)
        bookingRef: String, // booking code, when the caller knows it
        invoice: String, // merchantInvoiceNumber of the attempt
        paymentId: String, // bKash paymentID, when known
        tokenRef: String, // random access-token issuance ref (never the token): grant/refresh ↔ calls that used it
        parentTokenRef: String, // refresh only: issuance ref of the token it replaced
        body: Schema.Types.Mixed, // sanitized response body (secrets redacted)
        message: String, // transport error text, when the call failed to reach bKash
        ts: { type: String, required: true }, // ISO timestamp of the response
    },
    opts
);
bkashApiLog.index({ correlationId: 1, ts: 1 });
bkashApiLog.index({ invoice: 1 });
bkashApiLog.index({ paymentId: 1 });
bkashApiLog.index({ bookingRef: 1 });
bkashApiLog.index({ tokenRef: 1 });
export const BkashApiLogModel = reg("BkashApiLog", bkashApiLog);