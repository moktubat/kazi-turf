// Admin guarantees: branch scope, one check-in per booking, one balance collection, walk-ins vs holds.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addDays, dhakaParts, dhakaToUtc } from "@/lib/time";
import { AuditLogModel, BookingModel, CheckInModel, PaymentModel, RefundRecordModel } from "@/models";
import { checkIn, collectBalance } from "@/server/admin/operations";
import { getBookingDetail, searchBookings, searchBookingsPage } from "@/server/admin/search";
import { createWalkIn, quoteWalkIn } from "@/server/admin/walkin";
import type { ServerUser } from "@/server/auth/session";
import { createBooking } from "@/server/bookings";
import type { Booking } from "@/types/booking";
import { resetDb, startDb, stopDb } from "./helpers";
import { todayDhaka } from "@/lib/time.server";

const mkUser = (id: string, role: ServerUser["role"], branchIds: string[]): ServerUser => ({
    id, name: id, role, phone: "01354490362", email: null, branchIds, permissions: [],
});
const staff = mkUser("staff-bogura", "STAFF", ["bogura"]);
const admin = mkUser("admin", "SUPER_ADMIN", []);
const customer = mkUser("cust", "CUSTOMER", []);

// A confirmed booking that starts in 10 minutes: inside the check-in window.
const mk = (code: string, over: Partial<Booking> = {}): Booking => {
    const start = new Date(Date.now() + 10 * 60_000);
    return {
        id: `id-${code}`, bookingCode: code, customerId: "c1", customerName: "Rahim", phone: "01711112222",
        branchId: "bogura", pitchId: "bogura-b", date: dhakaParts(start).date,
        startAt: start.toISOString(), endAt: new Date(start.getTime() + 90 * 60_000).toISOString(),
        cellStarts: [start.toISOString()], slotCount: 1, bookingStatus: "CONFIRMED", paymentStatus: "PARTIALLY_PAID",
        subtotal: 1600, vatAmount: 0, total: 1600, advanceAmount: 640, balanceAmount: 960,
        advancePercentSnapshot: 40, vatRatePercentSnapshot: null, source: "online",
        holdExpiresAt: start.toISOString(), createdAt: new Date().toISOString(), ...over,
    };
};
const NAME = { identity: { method: "NAME" as const }, collectBalance: false };
const now = new Date(); // a fixed date drifts out of the booking window
const TODAY = await todayDhaka(now);
const cell = (h: number) => dhakaToUtc(addDays(TODAY, 1), h * 60).toISOString();

beforeAll(startDb, 180_000);
afterAll(stopDb);
beforeEach(resetDb);

describe("branch scope", () => {
    it("staff cannot read or search another branch's bookings", async () => {
        await BookingModel.create([mk("KT-TEST22"), mk("KT-TEST33", { id: "id-2", branchId: "other" })]);

        await expect(getBookingDetail(staff, "KT-TEST33")).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
        expect((await getBookingDetail(staff, "KT-TEST22")).booking.code).toBe("KT-TEST22");

        expect((await searchBookings(staff, {})).map((b) => b.code)).toEqual(["KT-TEST22"]);
        await expect(searchBookings(staff, { branch: "other" })).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await searchBookings(admin, {})).toHaveLength(2);
    });

    it("staff with no branch access cannot create walk-ins", async () => {
        const stranger = mkUser("stranger", "STAFF", []);
        await expect(
            createWalkIn(stranger, { pitchId: "bogura-b", cellStarts: [cell(12)], phone: "01733334444", name: "Karim", cashReceived: 2000 })
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
});

describe("check-in", () => {
    it("a booking cannot be checked in twice without a logged Super Admin override", async () => {
        await BookingModel.create(mk("KT-TEST22"));
        await checkIn(staff, "KT-TEST22", NAME);

        await expect(checkIn(staff, "KT-TEST22", NAME)).rejects.toMatchObject({ code: "CHECKIN_BLOCKED" });
        // Staff cannot override, even with a reason. An admin needs a reason too.
        await expect(checkIn(staff, "KT-TEST22", { ...NAME, overrideReason: "customer insists" })).rejects.toMatchObject({ code: "CHECKIN_BLOCKED" });
        await expect(checkIn(admin, "KT-TEST22", NAME)).rejects.toMatchObject({ code: "CHECKIN_BLOCKED" });

        await checkIn(admin, "KT-TEST22", { ...NAME, overrideReason: "Wristband lost, re-issued" });
        expect(await CheckInModel.countDocuments({})).toBe(2);
        expect(await AuditLogModel.countDocuments({ action: "CHECKIN_OVERRIDE" })).toBe(1);
        expect(await AuditLogModel.countDocuments({ action: "CHECKIN_BLOCKED" })).toBe(3);
    });

    it("two phones checking in at the same moment: exactly one wins", async () => {
        await BookingModel.create(mk("KT-TEST22"));
        const r = await Promise.allSettled([checkIn(staff, "KT-TEST22", NAME), checkIn(staff, "KT-TEST22", NAME)]);

        expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
        expect(await CheckInModel.countDocuments({})).toBe(1);
    });
});

describe("balance and walk-ins", () => {
    it("the balance can only be collected once, even if two staff tap together", async () => {
        await BookingModel.create(mk("KT-TEST22"));
        const r = await Promise.allSettled([collectBalance(staff, "KT-TEST22"), collectBalance(staff, "KT-TEST22")]);

        expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
        expect(await PaymentModel.countDocuments({ kind: "BALANCE" })).toBe(1);
        expect((await BookingModel.findOne({ bookingCode: "KT-TEST22" }).lean<Booking>())?.paymentStatus).toBe("PAID");
    });

    it("a walk-in cannot take a slot an online customer is holding, and cash must be 0…total", async () => {
        await createBooking(customer, { pitchId: "bogura-b", cellStarts: [cell(12)], phone: "01711111111" });
        await expect(
            createWalkIn(staff, { pitchId: "bogura-b", cellStarts: [cell(12)], phone: "01733334444", name: "Karim", cashReceived: 5000 })
        ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });

        const q = await quoteWalkIn(staff, "bogura-b", [cell(15)]);
        await expect(
            createWalkIn(staff, { pitchId: "bogura-b", cellStarts: [cell(15)], phone: "01733334444", name: "Karim", cashReceived: -1 })
        ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
        await expect(
            createWalkIn(staff, { pitchId: "bogura-b", cellStarts: [cell(15)], phone: "01733334444", name: "Karim", cashReceived: q.total + 1 })
        ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });

        const b = await createWalkIn(staff, { pitchId: "bogura-b", cellStarts: [cell(15)], phone: "01733334444", name: "Karim", cashReceived: q.advance });
        expect(b).toMatchObject({ source: "counter", bookingStatus: "CONFIRMED", paymentStatus: "PARTIALLY_PAID" });
        expect(b.balanceDue).toBe(q.total - q.advance);
        expect(await AuditLogModel.countDocuments({ action: "WALKIN_CREATED" })).toBe(1);
    });
});
describe("bKash transaction ID (trxID): search and booking details", () => {
    const payment = (id: string, bookingId: string, over: Record<string, unknown> = {}) => ({
        id, bookingId, provider: "BKASH", kind: "ADVANCE", amount: 640, status: "SUCCESS",
        providerPaymentId: `PID-${id}`, invoice: `INV-${id}`, createdAt: new Date().toISOString(), ...over,
    });

    beforeEach(async () => {
        // Codes must match the real format (^KT-[A-HJ-NP-Z2-9]{6}$: no 0/O/1/I) or detail lookups reject them.
        await BookingModel.create([
            mk("KT-TRXA22"),
            mk("KT-TRXB22", { id: "id-b" }),
            mk("KT-TRXC33", { id: "id-c", branchId: "other" }),
            mk("KT-CNTR44", { id: "id-d", source: "counter" }),
        ]);
        await PaymentModel.create([
            // Distinct createdAt: payments are listed oldest first.
            payment("pa1", "id-KT-TRXA22", { providerTxnId: "BKA7Q9ZX01", createdAt: "2026-11-20T10:00:00.000Z", verifiedAt: "2026-11-20T10:01:00.000Z" }),
            payment("pa2", "id-KT-TRXA22", { kind: "BALANCE", amount: 960, providerTxnId: "BKA7Q9ZX02", createdAt: "2026-11-21T10:00:00.000Z", verifiedAt: "2026-11-21T10:01:00.000Z" }),
            // A failed attempt: no trxID stored, only the bKash paymentID.
            payment("pb1", "id-b", { status: "FAILED", providerPaymentId: "BKA7Q9ZXFAIL" }),
            payment("pc1", "id-c", { providerTxnId: "BKA7Q9ZX99", verifiedAt: new Date().toISOString() }),
            payment("pd1", "id-d", { provider: "CASH", providerPaymentId: undefined, invoice: undefined }),
        ]);
    });

    it("finds bookings by a stored trxID (case-insensitive prefix), within the viewer's branches", async () => {
        expect((await searchBookings(staff, { q: "bka7q9zx02" })).map((b) => b.code)).toEqual(["KT-TRXA22"]);
        // Prefix of several trxIDs: staff only see their branch, Super Admin sees both.
        expect((await searchBookings(staff, { q: "BKA7Q9" })).map((b) => b.code)).toEqual(["KT-TRXA22"]);
        expect((await searchBookings(admin, { q: "BKA7Q9" })).map((b) => b.code).sort()).toEqual(["KT-TRXA22", "KT-TRXC33"]);
        // The paymentID of a failed attempt is NOT a transaction ID and is never matched.
        expect(await searchBookings(admin, { q: "BKA7Q9ZXFAIL" })).toEqual([]);
        // Booking code / name search still work alongside it.
        expect((await searchBookings(staff, { q: "KT-TRXB22" })).map((b) => b.code)).toEqual(["KT-TRXB22"]);
        // The page count uses the same query.
        expect((await searchBookingsPage(admin, { q: "BKA7Q9" })).total).toBe(2);
    });

    it("details list every payment with its own trxID / paymentID; cash rows carry no bKash reference", async () => {
        const { booking } = await getBookingDetail(staff, "KT-TRXA22");
        expect(booking.payments.map((p) => [p.kind, p.reference, p.providerPaymentId])).toEqual([
            ["ADVANCE", "BKA7Q9ZX01", "PID-pa1"],
            ["BALANCE", "BKA7Q9ZX02", "PID-pa2"],
        ]);
        expect(booking.payments[0].verifiedAt).toBeTruthy();
        expect(booking.payments[0].createdAt).toBeTruthy();

        const counter = (await getBookingDetail(staff, "KT-CNTR44")).booking;
        expect(counter.payments.map((p) => [p.provider, p.reference, p.providerPaymentId])).toEqual([["CASH", null, null]]);

        const failed = (await getBookingDetail(staff, "KT-TRXB22")).booking;
        expect(failed.payments[0]).toMatchObject({ status: "FAILED", reference: null, providerPaymentId: "BKA7Q9ZXFAIL" });
    });

    it("recorded refunds come back as safe summaries, separate from payments", async () => {
        await RefundRecordModel.create({
            id: "rf1", bookingId: "id-KT-TRXA22", bookingCode: "KT-TRXA22", decision: "APPROVED", approvedAmount: 640,
            method: "MANUAL", refundedAt: new Date().toISOString(), reference: "MANUAL-REF-1", status: "COMPLETED",
            providerTrxId: "BKA7Q9ZX01", bkashRequest: { secret: "x" }, bkashResponse: { raw: "y" }, lastError: "boom",
            createdAt: new Date().toISOString(),
        });
        const { refunds } = await getBookingDetail(staff, "KT-TRXA22");
        expect(refunds).toHaveLength(1);
        expect(refunds[0]).toMatchObject({ id: "rf1", status: "COMPLETED", approvedAmount: 640, method: "MANUAL", reference: "MANUAL-REF-1" });
        expect(Object.keys(refunds[0]).sort()).toEqual(
            ["approvedAmount", "createdAt", "decidedAt", "id", "method", "reference", "refundedAt", "status"]
        );
        expect(JSON.stringify(refunds)).not.toMatch(/secret|raw|boom/);
        expect((await getBookingDetail(staff, "KT-TRXB22")).refunds).toEqual([]);
    });
});
