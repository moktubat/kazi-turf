// A walk-in is a confirmed counter booking. Claims, booking, cash payment and audit entry
// are written in ONE transaction: all succeed or none do.
import "server-only";
import { randomUUID } from "crypto";
import { branches } from "@/data/branches";
import { policies } from "@/data/site";
import { applyCounterDiscount, counterDiscountError, type CounterDiscount } from "@/lib/counterDiscount";
import { extraChargeAmount, extraChargeError, EXTRA_CHARGE_REASON_MAX, type ExtraCharge } from "@/lib/extraCharge";
import { formatBDT } from "@/lib/format";
import { WALKIN_NOTE_MAX } from "@/lib/walkInNote";
import { addDays, dhakaParts, toHHMM } from "@/lib/time";
import { BookingModel, PaymentModel, UserModel } from "@/models";
import { logAudit } from "@/server/audit";
import { assertBranchAccess } from "@/server/auth/guards";
import type { ServerUser } from "@/server/auth/session";
import { getPitch, getPitchAvailability } from "@/server/availability";
import { newCode } from "@/server/bookings";
import { insertClaims } from "@/server/claims";
import { connectDb, tx } from "@/server/db/connect";
import { AppError } from "@/server/http";
import { quote } from "@/server/pricing";
import type { AdminBookingDto } from "@/types/admin";
import type { Booking } from "@/types/booking";
import { toAdminDto } from "./dto";
import { todayDhaka } from "@/lib/time.server";
import { sendEmail } from "../email";
import { runAfterResponse } from "../background";
import { bookingConfirmationTemplate } from "../email/templates";

/** Walk-in rules: staff may book a slot already in progress; everything else matches /book. */
export async function validateWalkIn(user: ServerUser, pitchId: string, cellStarts: string[], now: Date) {
    const pitch = getPitch(pitchId);
    if (!pitch || pitch.status !== "ACTIVE") throw new AppError("PITCH_NOT_FOUND", "This pitch is not available.", 404);
    assertBranchAccess(user, pitch.branchId);

    const branch = branches.find((b) => b.id === pitch.branchId);
    if (!branch || branch.status !== "ACTIVE") {
        throw new AppError("BRANCH_DISABLED", "This branch is not taking new bookings.", 409);
    }

    const unique = [...new Set(cellStarts)];
    if (unique.length === 0) throw new AppError("VALIDATION", "Pick a slot first.", 400);
    if (unique.length > pitch.maxConsecutiveSlots) {
        throw new AppError("TOO_MANY_SLOTS", `Up to ${pitch.maxConsecutiveSlots} consecutive slots.`, 400);
    }

    const dates = unique.map((iso) => {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) throw new AppError("INVALID_SLOT", "Invalid slot.", 400);
        return d;
    });
    dates.sort((a, b) => a.getTime() - b.getTime());

    const today = await todayDhaka(now);
    const date = dhakaParts(dates[0]).date;
    if (date < today || date > addDays(today, policies.bookingHorizonDays)) {
        throw new AppError("OUT_OF_RANGE", "Choose a date inside the booking window.", 400);
    }

    const cells = await getPitchAvailability(pitchId, date, now, { allowStarted: true, fresh: true });
    const picked = dates.map((d) => cells.find((c) => c.cellStart === d.toISOString()));
    if (picked.some((c) => !c)) throw new AppError("INVALID_SLOT", "That slot is not on this pitch's schedule.", 400);

    const step = (pitch.slotMinutes ?? policies.slotMinutes) * 60_000; // this field's own slot length
    for (let i = 1; i < picked.length; i++) {
        const gap = new Date(picked[i]!.cellStart).getTime() - new Date(picked[i - 1]!.cellStart).getTime();
        if (gap !== step) throw new AppError("NOT_CONSECUTIVE", "Pick consecutive slots only.", 400);
    }
    // Advisory check for a clear message. The unique index inside the transaction is the real guard.
    if (picked.some((c) => c!.status !== "AVAILABLE")) {
        throw new AppError("SLOT_UNAVAILABLE", "That slot is no longer available. Refresh the board.", 409);
    }

    return { pitch, branch, date, starts: dates };
}

export async function quoteWalkIn(user: ServerUser, pitchId: string, cellStarts: string[], now: Date = new Date()) {
    const v = await validateWalkIn(user, pitchId, cellStarts, now);
    return quote(pitchId, v.starts);
}

/** Registered customers only (never staff). Returns the name, nothing else. */
export async function findCustomerName(phone: string): Promise<string | null> {
    await connectDb();
    const u = await UserModel.findOne({ role: "CUSTOMER", status: "ACTIVE", phone }, { name: 1 }).lean<{ name: string }>();
    return u?.name ?? null;
}

export async function createWalkIn(
    user: ServerUser,
    input: {
        pitchId: string;
        cellStarts: string[];
        phone: string;
        name?: string;
        cashReceived: number;
        note?: string;
        discount?: CounterDiscount;
        additionalCharge?: ExtraCharge;
    },
    now: Date = new Date()
): Promise<AdminBookingDto> {
    const v = await validateWalkIn(user, input.pitchId, input.cellStarts, now);
    const q = quote(input.pitchId, v.starts);

    // Optional counter discount, checked against the real price on the server: it can
    // take the payable total down to ৳0 but never below.
    const discountError = counterDiscountError(input.discount, q.subtotal);
    if (discountError) {
        throw new AppError("INVALID_DISCOUNT", `Discount: ${discountError}.`, 400, { discount: discountError });
    }
    // Optional additional charge, ADDED after the discount. Same pattern as the
    // discount: the server re-checks the amount with the very same code the form
    // previews with (lib/extraCharge).
    const chargeError = extraChargeError(input.additionalCharge);
    if (chargeError) {
        throw new AppError("INVALID_CHARGE", `Additional charge: ${chargeError}.`, 400, {
            additionalCharge: chargeError,
        });
    }
    const charge = extraChargeAmount(input.additionalCharge);
    const priced = applyCounterDiscount(q, input.discount, charge);
    const discount = priced.discountAmount > 0 ? input.discount! : null;

    // Counter bookings need no minimum advance: staff may take anything from ৳0
    // (customer pays everything at the venue) up to the full (discounted) total. The
    // online /book flow follows the sport's advance — that rule lives in bookings/.
    if (!Number.isInteger(input.cashReceived) || input.cashReceived < 0 || input.cashReceived > priced.total) {
        throw new AppError(
            "INVALID_AMOUNT",
            `Cash received must be between ${formatBDT(0)} and ${formatBDT(priced.total)}.`,
            400,
            { cashReceived: `Between ${formatBDT(0)} and ${formatBDT(priced.total)}` }
        );
    }

    // Link to a registered customer when the phone matches, otherwise keep a counter-only record.
    const existing = await UserModel.findOne(
        { role: "CUSTOMER", status: "ACTIVE", phone: input.phone },
        { id: 1, name: 1 }
    ).lean<{ id: string; name: string }>();
    const customerName = existing?.name ?? input.name?.trim();
    if (!customerName || customerName.length < 2) {
        throw new AppError("VALIDATION", "Enter the customer's name.", 400, { name: "Enter the customer's name" });
    }

    const id = randomUUID();
    const startStrings = v.starts.map((d) => d.toISOString());
    const endAt = new Date(v.starts[v.starts.length - 1].getTime() + (v.pitch.slotMinutes ?? policies.slotMinutes) * 60_000);
    const paid = input.cashReceived;
    const note = input.note?.trim().slice(0, WALKIN_NOTE_MAX) || null;

    const booking: Booking = {
        id,
        bookingCode: await newCode(),
        customerId: existing?.id ?? `walkin:${input.phone}`,
        customerName,
        phone: input.phone,
        branchId: v.branch.id,
        pitchId: v.pitch.id,
        date: v.date,
        startAt: startStrings[0],
        endAt: endAt.toISOString(),
        cellStarts: startStrings,
        slotCount: startStrings.length,
        bookingStatus: "CONFIRMED",
        // PARTIALLY_PAID = confirmed with a balance due — also when nothing was taken
        // yet (paid 0), so balance collection, check-in and "Due" all keep working.
        paymentStatus: paid >= priced.total ? "PAID" : "PARTIALLY_PAID",
        subtotal: q.subtotal, // as priced, before the counter discount
        originalSubtotal: q.originalSubtotal,
        vatAmount: priced.vat,
        discountAmount: priced.discountAmount,
        discountType: discount?.type ?? null,
        discountValue: discount?.value ?? null,
        additionalChargeAmount: charge,
        additionalChargeReason:
            charge > 0 ? input.additionalCharge?.reason?.trim().slice(0, EXTRA_CHARGE_REASON_MAX) || null : null,
        total: priced.total,
        advanceAmount: paid, // what was actually received at the counter
        balanceAmount: priced.total - paid,
        advancePercentSnapshot: q.advancePercent,
        ...(q.advanceType === "FIXED" ? { advanceTypeSnapshot: "FIXED" as const, advanceFixedSnapshot: q.advanceFixedAmount ?? 0 } : {}),
        vatRatePercentSnapshot: q.vatRatePercent,
        source: "counter",
        holdExpiresAt: now.toISOString(),
        createdAt: now.toISOString(),
        createdFromIp: null,
        note,
    };

    await tx(async (s) => {
        await insertClaims(input.pitchId, startStrings, { state: "BOOKED", bookingId: id }, now, s);
        await BookingModel.create([booking], { session: s });
        // No advance taken: no ৳0 payment row (it would show as a fake receipt line).
        if (paid > 0) await PaymentModel.create(
            [
                {
                    id: randomUUID(),
                    bookingId: id,
                    provider: "CASH",
                    kind: "ADVANCE",
                    amount: paid,
                    currency: "BDT",
                    status: "SUCCESS",
                    verifiedAt: now.toISOString(),
                    receivedBy: user.id,
                    createdAt: now.toISOString(),
                },
            ],
            { session: s }
        );
        await logAudit(
            user,
            {
                action: "WALKIN_CREATED",
                entityType: "BOOKING",
                entityId: booking.bookingCode,
                branchId: booking.branchId,
                meta: {
                    pitch: v.pitch.name, date: v.date, slots: booking.slotCount, total: priced.total, cash: paid,
                    ...(priced.discountAmount > 0
                        ? { originalTotal: priced.originalTotal, discount: priced.discountAmount, discountType: discount!.type, discountValue: discount!.value }
                        : {}),
                    ...(charge > 0 ? { additionalCharge: charge, additionalChargeReason: booking.additionalChargeReason ?? undefined } : {}),
                    ...(note ? { note } : {}),
                },
            },
            { session: s }
        );
    });

    // ── EMAIL ──
    if (existing?.id) {
        runAfterResponse("walk-in confirmation email", async () => {
            const customer = await UserModel.findOne(
                { id: existing.id },
                { name: 1, email: 1 }
            ).lean<{ name: string; email: string | null }>();

            if (!customer?.email) return;

            const start = toHHMM(dhakaParts(new Date(booking.startAt)).minutes);
            const end = toHHMM(dhakaParts(new Date(booking.endAt)).minutes);

            const tpl = bookingConfirmationTemplate({
                name: customer.name,
                code: booking.bookingCode,
                pitchName: v.pitch.name,
                sport: v.pitch.sport,
                date: v.date,
                start,
                end,
                total: priced.total,
                discount: priced.discountAmount,
                additionalCharge: charge > 0 ? charge : undefined,
                additionalChargeReason: booking.additionalChargeReason,
                advance: paid,
                balance: priced.total - paid,
            });

            await sendEmail(
                { to: customer.email, subject: tpl.subject, html: tpl.html, text: tpl.text },
                { flow: "walkin_confirmation", idempotencyKey: `booking-confirmed-${booking.id}` }
            );
        });
    }

    return toAdminDto(booking, user, now);
}