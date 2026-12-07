import "server-only";
import { policies } from "@/data/site";
import { formatTime } from "@/lib/format";
import { dhakaParts } from "@/lib/time";
import { ChangeRequestModel, PaymentModel } from "@/models";
import type { ServerUser } from "@/server/auth/session";
import { settle, toDto } from "@/server/bookings";
import { connectDb } from "@/server/db/connect";
import type { AdminBookingDto, CheckInState } from "@/types/admin";
import type { Booking } from "@/types/booking";

export function checkInState(
    b: Booking,
    now: Date
): { state: CheckInState; message: string; opensAt: string } {
    const opens = new Date(
        new Date(b.startAt).getTime() -
        policies.checkInOpensMinutesBefore * 60_000
    );

    const opensAt = opens.toISOString();

    switch (b.bookingStatus) {
        case "CHECKED_IN":
            return {
                opensAt,
                state: "BLOCKED",
                message: `Already checked in${b.checkedInAt ? ` at ${formatTime(b.checkedInAt)}` : ""
                    }.`,
            };

        case "CANCELLED":
            return {
                opensAt,
                state: "BLOCKED",
                message: "This booking was cancelled.",
            };

        case "EXPIRED":
            return {
                opensAt,
                state: "BLOCKED",
                message: "This hold expired and was released.",
            };

        case "PENDING_PAYMENT":
            return {
                opensAt,
                state: "BLOCKED",
                message: "The advance payment is not verified yet.",
            };

        case "COMPLETED":
            return {
                opensAt,
                state: "BLOCKED",
                message: "This booking is checked out (closed).",
            };

        default:
            break;
    }

    if (b.bookingStatus === "CONFIRMED" && b.checkInUndoneAt) {
        return {
            opensAt,
            state: "BLOCKED",
            message: "This booking was checked in before and the check-in was undone. Only a Super Admin can check it in again.",
        };
    }

    if (now < opens) {
        return {
            opensAt,
            state: "OUTSIDE_WINDOW",
            message: `Check-in opens at ${formatTime(opens)}.`,
        };
    }

    if (now >= new Date(b.endAt)) {
        return {
            opensAt,
            state: "OUTSIDE_WINDOW",
            message: "This slot has already ended.",
        };
    }

    return {
        opensAt,
        state: "VALID",
        message: "Check-in is open.",
    };
}

/**
 * A balance can be collected at the counter while the booking is Booked or Checked in —
 * and also AFTER check-out, so a past booking (previous dates included) whose balance was
 * never taken can still be settled. Requires money actually remaining: PARTIALLY_PAID with
 * a positive balance.
 */
export function canCollectBalance(b: Booking): boolean {
    return (
        (b.bookingStatus === "CONFIRMED" ||
            b.bookingStatus === "CHECKED_IN" ||
            b.bookingStatus === "COMPLETED") &&
        b.paymentStatus === "PARTIALLY_PAID" &&
        b.balanceAmount > 0
    );
}

/** The booking is closed for good once checked out: payment complete. */
export function canCheckOut(b: Booking): boolean {
    return (
        (b.bookingStatus === "CONFIRMED" || b.bookingStatus === "CHECKED_IN") &&
        (b.paymentStatus === "PARTIALLY_PAID" || b.paymentStatus === "PAID")
    );
}

type OpenRequestDoc = { bookingCode: string; kind: "CANCEL" | "RESCHEDULE"; reason: string; createdAt: string };
type PaymentDoc = {
    id: string; bookingId: string; provider: "BKASH" | "CASH"; kind: "ADVANCE" | "BALANCE"; amount: number;
    status: "PENDING" | "SUCCESS" | "FAILED" | "VOIDED"; providerTxnId?: string; providerPaymentId?: string;
    verifiedAt?: string; createdAt: string;
    receivedBy?: string;
};

/**
 * May this viewer reverse this recorded cash balance payment (undo check-out, "it was
 * never actually received")? A Super Admin may always. Staff only cash they recorded
 * themselves, on the same day (Dhaka): taking back someone else's or an older cash
 * record would let collected cash disappear, so that stays a Super Admin decision.
 */
export function mayReverseCash(
    viewer: ServerUser,
    p: Pick<PaymentDoc, "provider" | "kind" | "status" | "receivedBy" | "verifiedAt" | "createdAt">,
    now: Date
): boolean {
    if (p.provider !== "CASH" || p.kind !== "BALANCE" || p.status !== "SUCCESS") return false;
    if (viewer.role === "SUPER_ADMIN") return true;
    const at = p.verifiedAt ?? p.createdAt;
    return p.receivedBy === viewer.id && dhakaParts(new Date(at)).date === dhakaParts(now).date;
}

/** The latest cash balance payment on a checked-out, fully paid booking, if the viewer may reverse it. */
export function reversibleCashOf(b: Booking, pays: PaymentDoc[], viewer: ServerUser, now: Date): PaymentDoc | null {
    if (b.bookingStatus !== "COMPLETED" || b.paymentStatus !== "PAID") return null;
    const last = [...pays].reverse().find((p) => p.provider === "CASH" && p.kind === "BALANCE" && p.status === "SUCCESS");
    return last && mayReverseCash(viewer, last, now) ? last : null;
}
/** A booking's open change request and its payments (oldest first), loaded ahead of time. */
interface Related {
    openReq: OpenRequestDoc | null;
    pays: PaymentDoc[];
}

/**
 * Many bookings at once (the Bookings list): two queries for the whole page instead of
 * two per row. Same output as calling toAdminDto on each booking.
 */
export async function toAdminDtos(rows: Booking[], viewer: ServerUser, now: Date = new Date()): Promise<AdminBookingDto[]> {
    if (rows.length === 0) return [];
    await connectDb();
    const [reqs, pays] = await Promise.all([
        ChangeRequestModel.find({ bookingCode: { $in: rows.map((b) => b.bookingCode) }, status: "OPEN" }).lean<OpenRequestDoc[]>(),
        PaymentModel.find({ bookingId: { $in: rows.map((b) => b.id) } }).sort({ createdAt: 1 }).lean<PaymentDoc[]>(),
    ]);
    const reqBy = new Map<string, OpenRequestDoc>();
    for (const r of reqs) if (!reqBy.has(r.bookingCode)) reqBy.set(r.bookingCode, r); // findOne: first match wins
    const paysBy = new Map<string, PaymentDoc[]>();
    for (const p of pays) paysBy.set(p.bookingId, [...(paysBy.get(p.bookingId) ?? []), p]);
    return Promise.all(
        rows.map((b) => toAdminDto(b, viewer, now, { openReq: reqBy.get(b.bookingCode) ?? null, pays: paysBy.get(b.id) ?? [] }))
    );
}

export async function toAdminDto(
    b0: Booking,
    viewer: ServerUser,
    now: Date = new Date(),
    related?: Related
): Promise<AdminBookingDto> {
    const b = await settle(b0, now);

    await connectDb();

    const [openReq, pays] = related
        ? [related.openReq, related.pays]
        : await Promise.all([
            ChangeRequestModel.findOne({
                bookingCode: b.bookingCode,
                status: "OPEN",
            }).lean<OpenRequestDoc | null>(),

            PaymentModel.find({ bookingId: b.id })
                .sort({ createdAt: 1 })
                .lean<PaymentDoc[]>(),
        ]);

    const base = toDto(b, now);
    const check = checkInState(b, now);
    const reversible = reversibleCashOf(b, pays, viewer, now);

    return {
        ...base,

        customerName: b.customerName,
        phone: b.phone,
        source: b.source,

        checkedInAt: b.checkedInAt ?? null,
        cancelReason: b.cancelReason ?? null,
        note: b.note ?? null,

        payments: pays.map((p) => ({
            id: p.id,
            provider: p.provider,
            kind: p.kind,
            amount: p.amount,
            status: p.status,
            // bKash references exist only on bKash rows; a cash row never carries one.
            reference: p.provider === "BKASH" ? (p.providerTxnId ?? null) : null,
            providerPaymentId: p.provider === "BKASH" ? (p.providerPaymentId ?? null) : null,
            createdAt: p.createdAt,
            verifiedAt: p.verifiedAt ?? null,
            at: p.verifiedAt ?? p.createdAt,
        })),

        changeRequest: openReq
            ? {
                kind: openReq.kind,
                reason: openReq.reason,
                createdAt: openReq.createdAt,
            }
            : null,

        checkIn: {
            state: check.state,
            message: check.message,
            opensAt: check.opensAt,
        },

        can: {
            checkIn: check.state !== "BLOCKED",

            overrideCheckIn:
                viewer.role === "SUPER_ADMIN" &&
                (b.bookingStatus === "CHECKED_IN" || (b.bookingStatus === "CONFIRMED" && !!b.checkInUndoneAt)),

            collectBalance: canCollectBalance(b),

            checkOut: canCheckOut(b),

            undoCheckOut: b.bookingStatus === "COMPLETED",

            cancel:
                (b.bookingStatus === "CONFIRMED" ||
                    b.bookingStatus === "PENDING_PAYMENT") &&
                b.paymentStatus !== "PENDING",

            // Refunds are NOT a drawer action: a booking with money to return goes through
            // the Super-Admin refund review workflow (RefundReview), which reads the
            // paymentStatus directly. The legacy "record refund" button was retired.
            handleRequest: !!openReq,

            // The counter discount, the additional charge and the staff note can be added
            // or changed while the booking is live. A bKash payment in flight (PENDING)
            // locks all three; finished bookings (cancelled / expired) are out of reach.
            editDiscount:
                (b.bookingStatus === "CONFIRMED" || b.bookingStatus === "CHECKED_IN") &&
                (b.paymentStatus === "PARTIALLY_PAID" || b.paymentStatus === "PAID"),

            editCharge:
                (b.bookingStatus === "CONFIRMED" || b.bookingStatus === "CHECKED_IN") &&
                (b.paymentStatus === "PARTIALLY_PAID" || b.paymentStatus === "PAID"),

            editNote:
                (b.bookingStatus === "CONFIRMED" || b.bookingStatus === "CHECKED_IN") &&
                b.paymentStatus !== "PENDING",

            undoCheckIn: b.bookingStatus === "CHECKED_IN",
        },

        reversibleCash: reversible
            ? { id: reversible.id, amount: reversible.amount, at: reversible.verifiedAt ?? reversible.createdAt }
            : null,

        // The discount as entered (type + value), so the panel's discount form can prefill
        // it; null when the booking has no counter discount.
        discountType: b.discountType ?? null,
        discountValue: b.discountValue ?? null,
        // The venue's VAT mode: the discount form re-derives the totals client-side with
        // the very same helpers the server uses (lib/counterDiscount + lib/pricing).
        vatMode: policies.vatMode,

        vatRegistrationNo:
            b.vatRatePercentSnapshot && policies.vatRegistrationNo
                ? policies.vatRegistrationNo
                : "",
    };
}