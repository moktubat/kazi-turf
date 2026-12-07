import type { BookingStatus, PaymentStatus, SlotStatus } from "@/types";
import type { ChangeKind } from "@/types/account";
import type { BookingDto } from "@/types/booking";
import type { AuditAction, AuditMeta } from "@/types/ops";
import type { Cell } from "@/server/availability";

export type CheckInState = "VALID" | "OUTSIDE_WINDOW" | "BLOCKED";

export interface PaymentDto {
    id: string;
    provider: "BKASH" | "CASH";
    kind: "ADVANCE" | "BALANCE";
    amount: number;
    status: "PENDING" | "SUCCESS" | "FAILED" | "VOIDED";
    /** bKash trxID (Payment.providerTxnId). Only set on a VERIFIED bKash payment; never on cash. */
    reference: string | null;
    /** bKash paymentID (checkout session, Payment.providerPaymentId). Not a transaction ID. */
    providerPaymentId: string | null;
    /** When the payment record was created (checkout started / cash recorded). */
    createdAt: string;
    /** When the payment was verified (bKash execute/query) or the cash was recorded. */
    verifiedAt: string | null;
    at: string;
}

/**
 * A recorded refund, read-only (Booking details). Safe fields only: the stored bKash
 * request/response bodies and error text are never sent to the browser.
 */
export interface RefundSummaryDto {
    id: string;
    status: "PENDING" | "APPROVED" | "REJECTED" | "PROCESSING" | "COMPLETED" | "FAILED";
    approvedAmount: number | null;
    method: "MANUAL" | "BKASH_API" | null;
    refundedAt: string | null;
    reference: string | null;
    decidedAt: string | null;
    createdAt: string | null;
}

export interface AdminBookingDto extends BookingDto {
    customerName: string;
    phone: string;
    source: "online" | "counter";
    checkedInAt: string | null;
    cancelReason: string | null;
    /** Staff note from the walk-in form ("Paid", "Unpaid", …). */
    note: string | null;
    payments: PaymentDto[];
    changeRequest: { kind: ChangeKind; reason: string; createdAt: string } | null;
    checkIn: { state: CheckInState; message: string; opensAt: string };
    can: {
        checkIn: boolean;
        overrideCheckIn: boolean;
        collectBalance: boolean;
        /** Staff checked out the booking: payment complete, the day is closed. (CONFIRMED or CHECKED_IN → COMPLETED.) */
        checkOut: boolean;
        /** Undo a check-out: the booking goes back to Checked in (or Booked, if it was never checked in). */
        undoCheckOut: boolean;
        cancel: boolean;
        handleRequest: boolean;
        /** Staff may add or change the counter discount (Booked or Checked in, no payment in flight). */
        editDiscount: boolean;
        /** Staff may add or change the additional charge (Booked or Checked in, no payment in flight). */
        editCharge: boolean;
        /** Staff may add or change the staff note (Booked or Checked in). */
        editNote: boolean;
        /** Staff may undo a check-in: the booking goes back to Booked. */
        undoCheckIn: boolean;
    };
    /**
     * On a checked-out booking: the latest cash balance payment this viewer may reverse when
     * undoing the check-out (so the balance shows as due again). Null when there is none, or
     * when the viewer may not reverse it (staff: only cash they recorded themselves, today).
     */
    reversibleCash: { id: string; amount: number; at: string } | null;
    /** The discount as staff entered it (null when none) — prefills the panel's discount form. */
    discountType: "FIXED" | "PERCENT" | null;
    discountValue: number | null;
    /** The venue's VAT mode, so the discount form previews totals exactly like the server. */
    vatMode: "inclusive" | "exclusive";
    vatRegistrationNo: string;
}

export interface AuditEntryDto {
    id: string;
    action: AuditAction;
    actorName: string;
    at: string;
    meta: AuditMeta;
}

export interface BoardBooking {
    code: string;
    customerName: string;
    bookingStatus: BookingStatus;
    paymentStatus: PaymentStatus;
    balanceDue: number;
}

export interface BoardCell extends Cell {
    reason?: string;
    booking?: BoardBooking;
}

export interface BoardPitch {
    id: string;
    name: string;
    sport: string;
    format: string;
    maxConsecutiveSlots: number;
    cells: BoardCell[];
}

export interface BoardResponse {
    branchId: string;
    branchName: string;
    date: string;
    updatedAt: string;
    pitches: BoardPitch[];
    stats: {
        arrivalsPending: number;
        checkedIn: number;
        /** Of the checked-in bookings, how many still have a balance due ("Checked in · Due"). */
        checkedInDue: number;
        /** NEW: bookings of the day that are checked out (payment complete, closed). */
        checkedOut: number;
        /** Kept for the API; the desk now shows the collected/sales/advance/pending quartet below. */
        cashCollected: number;
        /** Gross total of the day's active bookings (confirmed + checked in + checked out). */
        totalSales: number;
        /** NEW: money actually received on the day's active bookings (advance + balances, cash and bKash). */
        collected: number;
        /** Every ADVANCE payment (cash or bKash) on the day's active bookings, whenever it was paid. */
        advanceCollected: number;
        /** Sum over the day's active bookings of (total − everything paid so far on that booking). */
        pendingCash: number;
        openRequests: number;
    };
}

export type { SlotStatus };