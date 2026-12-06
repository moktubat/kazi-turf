export const AUDIT_ACTIONS = [
    "WALKIN_CREATED",
    "BOOKING_CANCELLED",
    "SLOT_BLOCKED",
    "SLOT_UNBLOCKED",
    "BALANCE_COLLECTED",
    "CHECKED_IN",
    "CHECKED_OUT", // NEW: staff closed the booking after the game (payment complete)
    "CHECKOUT_UNDONE", // NEW: a check-out was undone (booking went back to Checked in)
    "PAYMENT_REVERSED", // a recorded cash balance was reversed on undo check-out (it shows as due again)
    "CHECKIN_OVERRIDE",
    "CHECKIN_BLOCKED",
    "CHECKIN_UNDONE",
    "DISCOUNT_UPDATED",
    "CHARGE_UPDATED",
    "NOTE_UPDATED",
    "REFUND_REVIEW_OPENED", // a refund audit record was opened (Super Admin)
    "REFUND_APPROVED", // the review was approved; the amount and applied rule are in meta
    "REFUND_REJECTED", // the review was rejected; the reason is in meta
    "REFUND_COMPLETED_MANUAL", // the venue paid the refund by hand (reference in meta)
    "REFUND_COMPLETED_BKASH", // the bKash Refund API ran on an explicit admin action
    "REFUND_BKASH_UNKNOWN", // bKash gave no definitive answer; check refund status before retrying
    "REFUND_BKASH_FAILED", // bKash definitively refused the refund (error in meta)
    "CHANGE_REQUEST_HANDLED",
    "BOOKING_CREATED",
    "PAYMENT_FAILED",
    "PAYMENT_ANOMALY",
    "PAYMENT_VERIFIED",
    "LATE_PAYMENT_REFUND",
    "PROFILE_CHANGED",
    "PASSWORD_CHANGED",
    "CHANGE_REQUESTED",
    "PRICE_CHANGED",
    "ROLE_CHANGED",
    "POLICY_CHANGED",
    "BRANCH_CHANGED",
    "PITCH_CHANGED",
    "STAFF_CREATED",
    "PASSWORD_RESET",
    "INQUIRY_HANDLED",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export type AuditMeta = Record<string, string | number | boolean | null>;

export interface AuditLog {
    id: string;
    actorId: string;
    actorName: string;
    action: AuditAction;
    entityType:
    | "BOOKING"
    | "SLOT"
    | "PITCH"
    | "PRICE_ADJUSTMENT"
    | "BRANCH"
    | "USER"
    | "POLICY"
    | "INQUIRY";
    entityId: string;
    branchId: string | null;
    meta: AuditMeta;
    at: string;
}

export interface CheckIn {
    id: string;
    bookingId: string;
    checkedInAt: string;
    checkedInBy: string;
    result: "OK" | "OVERRIDE";
    balanceCollected: number;
    /** Reason given for an out-of-rules check-in; null when none was given. */
    reason?: string | null;
    /** Set when staff undid this check-in (the booking went back to Booked). */
    undoneAt?: string | null;
    undoneBy?: string | null;
}

export interface Payment {
    id: string;
    bookingId: string;
    provider: "BKASH" | "CASH";
    kind: "ADVANCE" | "BALANCE";
    providerPaymentId?: string; // bKash paymentID (checkout session)
    providerTxnId?: string; // bKash trxID, set only after verification
    invoice?: string; // merchantInvoiceNumber we sent
    amount: number;
    currency: "BDT";
    /** VOIDED: a recorded cash payment staff reversed (it was never actually received). Counts as nothing. */
    status: "PENDING" | "SUCCESS" | "FAILED" | "VOIDED";
    voidedAt?: string;
    voidedBy?: string;
    voidReason?: string;
    failureReason?: "FAILED" | "CANCELLED" | "ABANDONED" | "CREATE_FAILED" | "MISMATCH";
    anomaly?: string; // needs a human: shown in Insights > Needs attention
    verifiedAt?: string;
    receivedBy?: string;
    createdAt: string;
}

/**
 * Frozen snapshot of ONE successful payment on the booking, taken when the review was
 * opened. The bKash Refund API is always called against ONE original transaction — a
 * combined amount is never silently sent against a single payment — so the record keeps
 * every successful payment and its provider references.
 */
export interface RefundPaymentSnapshot {
    id: string; // our Payment.id
    provider: "BKASH" | "CASH";
    providerPaymentId?: string; // bKash paymentID (BKASH only)
    providerTxnId?: string; // bKash original trxID (BKASH only)
    amount: number;
    invoice?: string;
}

/**
 * Refund audit trail (see RefundRecordModel). Refunds are decided by a Super Admin and
 * executed manually; a bKash API refund runs only after an explicit admin trigger.
 */
import type { RefundCalc } from "@/lib/refund-policy";

export interface RefundRecord {
    id: string;
    bookingId: string;
    bookingCode: string;
    branchId?: string;
    paymentId?: string; // our Payment.id the refund is against
    providerPaymentId?: string; // bKash paymentID
    providerTrxId?: string; // bKash original trxID
    /** Every successful payment on the booking, frozen when the review was opened. */
    payments?: RefundPaymentSnapshot[];
    slotTimes?: string[]; // original slot start times (UTC ISO)
    requestedAt?: string; // when the customer's refund/cancellation request arrived
    requestedReason?: string;
    collectedAmount?: number; // bKash advance actually received
    calculatedAmount?: number | null; // null: the policy could not be computed — manual decision
    /** How calculatedAmount was derived: the owner-approved policy applied to the frozen facts. */
    calculation?: RefundCalc | null;
    appliedRule?: string; // the rule the admin applied
    decision: "PENDING" | "APPROVED" | "REJECTED";
    decisionNote?: string;
    decidedBy?: string;
    decidedAt?: string;
    approvedAmount?: number;
    method?: "MANUAL" | "BKASH_API";
    refundedAt?: string; // actual refund date/time
    reference?: string; // manual reference or bKash refundTrxId
    status: "PENDING" | "APPROVED" | "REJECTED" | "PROCESSING" | "COMPLETED" | "FAILED";
    bkashRequest?: Record<string, unknown>; // stored only when the bKash refund API was actually used
    bkashResponse?: Record<string, unknown>;
    lastError?: string;
    createdAt?: string; // when the review was opened (see RefundRecordModel)
}