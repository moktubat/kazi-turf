// Sport-wise advance payment (Setup → Venue → each sport): any whole 0–100% for day
// (6 AM–12 AM) and night (12 AM–6 AM) slots. Each sport uses its own setting in the online
// quote, the booking, and the walk-in suggestion; 0% books online with nothing to pay; old
// sports without a setting fall back to the venue-wide Policies values; saved bookings keep
// the amounts they were made with.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { branches } from "@/data/branches";
import { pricingRules } from "@/data/pricing";
import { policies } from "@/data/site";
import {
    advanceAmount, advanceDue, advancePercentAt, advanceRuleAt, isNightStart, isValidAdvanceFixed, isValidAdvancePercent,
    sportAdvance, sportAdvanceLines, sportConfigFor,
} from "@/lib/advance";
import { addDays, dhakaToUtc } from "@/lib/time";
import { todayDhaka } from "@/lib/time.server";
import { BookingModel, PaymentModel, SlotClaimModel } from "@/models";
import { branchUpdateSchema } from "@/schemas/setup";
import { getSetupData, updateBranch } from "@/server/admin/setup";
import { quoteWalkIn } from "@/server/admin/walkin";
import type { ServerUser } from "@/server/auth/session";
import { createBooking, getBookingForUser } from "@/server/bookings";
import { quote } from "@/server/pricing";
import type { SportConfig } from "@/types";
import type { Booking } from "@/types/booking";
import { resetDb, startDb, stopDb } from "./helpers";

vi.mock("next/cache", () => ({ revalidatePath: () => undefined, revalidateTag: () => undefined }));

const mk = (id: string, role: ServerUser["role"], branchIds: string[] = []): ServerUser => ({
    id, name: id, role, phone: "01354490362", email: null, branchIds, permissions: [],
});
const admin = mk("admin", "SUPER_ADMIN");
const staff = mk("staff-bogura", "STAFF", ["bogura"]);
const customer = mk("cust-sport-adv", "CUSTOMER");

// Slots are 90 minutes from 00:00, so starts like 18:00, 19:30, 21:00 and 22:30 exist.
// Fixture fields (helpers.ts): bogura-a and bogura-b are Football, bogura-c is Cricket.
const FOOTBALL = "bogura-a";
const CRICKET = "bogura-c";

type AdvFields =
    | "advancePercent" | "nightAdvancePercent"
    | "advanceType" | "advanceFixedAmount" | "nightAdvanceType" | "nightAdvanceFixedAmount";

function setSport(name: string, adv: Partial<Pick<SportConfig, AdvFields>>) {
    const sc = branches[0].sportConfigs.find((s) => s.name === name)!;
    delete sc.advancePercent;
    delete sc.nightAdvancePercent;
    delete sc.advanceType;
    delete sc.advanceFixedAmount;
    delete sc.nightAdvanceType;
    delete sc.nightAdvanceFixedAmount;
    Object.assign(sc, adv);
}

describe("advance helpers", () => {
    it.each([
        [0, 2400, 0],
        [20, 2400, 480],
        [30, 2400, 720],
        [50, 2400, 1200],
        [100, 2400, 2400],
    ])("%i%% of ৳%i is ৳%i", (pct, total, want) => {
        expect(advanceAmount(total, pct)).toBe(want);
    });

    it("a low percentage never rounds a required advance down to ৳0; 0% is exactly ৳0", () => {
        expect(advanceAmount(30, 1)).toBe(1);
        expect(advanceAmount(30, 0)).toBe(0);
        expect(advanceAmount(0, 50)).toBe(0);
    });

    it("night = slots starting 12 AM–6 AM", () => {
        expect(isNightStart(0)).toBe(true);
        expect(isNightStart(5 * 60 + 59)).toBe(true);
        expect(isNightStart(6 * 60)).toBe(false);
        expect(advancePercentAt({ advancePercent: 30, nightAdvancePercent: 100 }, 3 * 60)).toBe(100);
        expect(advancePercentAt({ advancePercent: 30, nightAdvancePercent: 100 }, 18 * 60)).toBe(30);
    });

    it("a sport without its own setting falls back to the venue-wide policy", () => {
        expect(sportAdvance(undefined, { advancePercent: 30, nightAdvancePercent: 100 })).toEqual({ advancePercent: 30, nightAdvancePercent: 100 });
        expect(sportAdvance({ advancePercent: 0 }, { advancePercent: 30, nightAdvancePercent: 100 })).toEqual({ advancePercent: 0, nightAdvancePercent: 100 });
        expect(sportAdvance({ advancePercent: 50, nightAdvancePercent: 20 }, { advancePercent: 30 })).toEqual({ advancePercent: 50, nightAdvancePercent: 20 });
    });

    it("finds the sport by name (pitches store the name) or id", () => {
        expect(sportConfigFor(branches[0], "Cricket")?.id).toBe("cricket");
        expect(sportConfigFor(branches[0], "football")?.id).toBe("football");
        expect(sportConfigFor(branches[0], "Hockey")).toBeUndefined();
    });

    it("only whole numbers 0–100 are valid", () => {
        for (const n of [0, 1, 20, 30, 50, 99, 100]) expect(isValidAdvancePercent(n)).toBe(true);
        for (const n of [-1, 101, 12.5, NaN, "30"]) expect(isValidAdvancePercent(n)).toBe(false);
    });

    it("customer wording lists each active sport's own setting", () => {
        const lines = sportAdvanceLines(
            {
                sportConfigs: [
                    { id: "badminton", name: "Badminton", image: "", active: true, advancePercent: 30, nightAdvancePercent: 30 },
                    { id: "football", name: "Football", image: "", active: true, advancePercent: 50, nightAdvancePercent: 100 },
                    { id: "tt", name: "Table Tennis", image: "", active: true, advancePercent: 0, nightAdvancePercent: 0 },
                    { id: "old", name: "Hidden", image: "", active: false, advancePercent: 10 },
                ],
            },
            { advancePercent: 30, nightAdvancePercent: 100 }
        );
        expect(lines).toEqual([
            "Badminton: 30%",
            "Football: 50% (slots starting 12 AM–6 AM: 100%, the full price)",
            "Table Tennis: no advance",
        ]);
    });
});

describe("venue schema: sport advance", () => {
    const payload = (adv: Record<string, unknown>) => ({
        ...branches[0],
        sportConfigs: branches[0].sportConfigs.map((s, i) => (i === 0 ? { ...s, ...adv } : s)),
    });

    it.each([0, 20, 30, 50, 100])("accepts %i%% for day and night", (n) => {
        expect(branchUpdateSchema.safeParse(payload({ advancePercent: n, nightAdvancePercent: n })).success).toBe(true);
    });

    it.each([-1, 101, 12.5])("rejects %s", (n) => {
        expect(branchUpdateSchema.safeParse(payload({ advancePercent: n })).success).toBe(false);
        expect(branchUpdateSchema.safeParse(payload({ nightAdvancePercent: n })).success).toBe(false);
    });

    it("still accepts a sport sent without advance fields (older clients)", () => {
        expect(branchUpdateSchema.safeParse(payload({})).success).toBe(true);
    });

    it.each([0, 200, 500])("accepts a fixed ৳%i for day and night", (n) => {
        expect(branchUpdateSchema.safeParse(payload({
            advanceType: "FIXED", advanceFixedAmount: n, nightAdvanceType: "FIXED", nightAdvanceFixedAmount: n,
        })).success).toBe(true);
    });

    it.each([-1, -200, 12.5, 199.99])("rejects a fixed amount of %s (whole taka, 0 or more)", (n) => {
        expect(branchUpdateSchema.safeParse(payload({ advanceType: "FIXED", advanceFixedAmount: n })).success).toBe(false);
        expect(branchUpdateSchema.safeParse(payload({ nightAdvanceType: "FIXED", nightAdvanceFixedAmount: n })).success).toBe(false);
    });

    it("rejects fixed mode with no amount, and an unknown payment type", () => {
        expect(branchUpdateSchema.safeParse(payload({ advanceType: "FIXED" })).success).toBe(false);
        expect(branchUpdateSchema.safeParse(payload({ nightAdvanceType: "FIXED" })).success).toBe(false);
        expect(branchUpdateSchema.safeParse(payload({ advanceType: "AMOUNT", advanceFixedAmount: 200 })).success).toBe(false);
    });

    it.each([-1, 101, 12.5])("an invalid percentage %s is still rejected alongside a fixed setting", (n) => {
        expect(branchUpdateSchema.safeParse(payload({ advanceType: "FIXED", advanceFixedAmount: 200, advancePercent: n })).success).toBe(false);
        expect(branchUpdateSchema.safeParse(payload({ nightAdvanceType: "PERCENT", nightAdvancePercent: n })).success).toBe(false);
    });
});

describe("fixed-amount advance helpers", () => {
    const FIXED = (value: number) => ({ type: "FIXED" as const, value });
    const PERCENT = (value: number) => ({ type: "PERCENT" as const, value });

    it.each([
        [1500, 200, 200, 1300],
        [1500, 500, 500, 1000],
        [300, 500, 300, 0], // capped at the total
        [1500, 0, 0, 1500], // ৳0 = no advance
    ])("total ৳%i, fixed ৳%i → advance ৳%i, payable at venue ৳%i", (total, fixed, advance, balance) => {
        const a = advanceDue(total, FIXED(fixed));
        expect(a).toBe(advance);
        expect(total - a).toBe(balance);
    });

    it("a fixed amount on a ৳0 total asks for nothing", () => {
        expect(advanceDue(0, FIXED(200))).toBe(0);
    });

    it("percentage mode calculates exactly as before (rounding and ৳1 minimum)", () => {
        expect(advanceDue(1500, PERCENT(20))).toBe(300);
        expect(advanceDue(1500, PERCENT(0))).toBe(0);
        for (const [total, pct] of [[1500, 20], [1500, 0], [1500, 100], [30, 1], [1001, 33], [1003, 50], [0, 50]]) {
            expect(advanceDue(total, PERCENT(pct))).toBe(advanceAmount(total, pct));
        }
        expect(advanceAmount(30, 1)).toBe(1); // never rounds a required advance down to ৳0
        expect(advanceAmount(1001, 33)).toBe(330); // 330.33 → 330
        expect(advanceAmount(1003, 50)).toBe(502); // 501.5 → 502
    });

    it("day and night each use their own type and value, split at 6 AM", () => {
        const adv = sportAdvance(
            { advancePercent: 30, nightAdvancePercent: 100, nightAdvanceType: "FIXED", nightAdvanceFixedAmount: 500 },
            { advancePercent: 30, nightAdvancePercent: 100 }
        );
        for (const m of [0, 3 * 60, 5 * 60 + 59]) expect(advanceRuleAt(adv, m)).toEqual(FIXED(500));
        for (const m of [6 * 60, 18 * 60, 23 * 60 + 59]) expect(advanceRuleAt(adv, m)).toEqual(PERCENT(30));

        const flipped = sportAdvance(
            { advancePercent: 30, nightAdvancePercent: 40, advanceType: "FIXED", advanceFixedAmount: 200 },
            { advancePercent: 30, nightAdvancePercent: 100 }
        );
        expect(advanceRuleAt(flipped, 6 * 60)).toEqual(FIXED(200));
        expect(advanceRuleAt(flipped, 5 * 60 + 59)).toEqual(PERCENT(40));
    });

    it("a sport with no payment type saved behaves as percentage, unchanged", () => {
        const fb = { advancePercent: 30, nightAdvancePercent: 100 };
        const adv = sportAdvance({ advancePercent: 20, nightAdvancePercent: 40 }, fb);
        expect(adv).toEqual({ advancePercent: 20, nightAdvancePercent: 40 });
        expect(advanceRuleAt(adv, 18 * 60)).toEqual(PERCENT(20));
        expect(advanceRuleAt(adv, 3 * 60)).toEqual(PERCENT(40));
        expect(advanceRuleAt(sportAdvance(undefined, fb), 18 * 60)).toEqual(PERCENT(30));
    });

    it("fixed mode without a valid amount, or PERCENT with a leftover amount, stays percentage", () => {
        const fb = { advancePercent: 30, nightAdvancePercent: 100 };
        for (const bad of [undefined, -5, 12.5]) {
            const adv = sportAdvance({ advancePercent: 20, advanceType: "FIXED", advanceFixedAmount: bad }, fb);
            expect(advanceRuleAt(adv, 18 * 60)).toEqual(PERCENT(20));
        }
        const leftover = sportAdvance({ advancePercent: 20, advanceType: "PERCENT", advanceFixedAmount: 500 }, fb);
        expect(leftover).toEqual({ advancePercent: 20, nightAdvancePercent: 100 });
        expect(advanceRuleAt(leftover, 18 * 60)).toEqual(PERCENT(20));
    });

    it("only whole taka amounts from ৳0 are valid fixed amounts", () => {
        for (const n of [0, 1, 200, 500, 1_000_000]) expect(isValidAdvanceFixed(n)).toBe(true);
        for (const n of [-1, 12.5, NaN, Infinity, "200", null, 1_000_001]) expect(isValidAdvanceFixed(n)).toBe(false);
    });
});

describe("each sport uses its own advance", () => {
    let day = "";
    let cell: (h: number) => string;
    const nightRule = (pitchId: string) => ({
        id: `${pitchId}-night`, pitchId, days: [0, 1, 2, 3, 4, 5, 6], startTime: "00:00", endTime: "06:00",
        pricePerSlot: 2000, tier: "Off-peak" as const, discountType: null, discountDirection: null, discountValue: null,
    });

    beforeAll(async () => {
        await startDb();
        day = addDays(await todayDhaka(new Date()), 2);
        cell = (h: number) => dhakaToUtc(day, h * 60).toISOString();
        // Fixture prices start at 06:00; add a 12–6 AM price so night slots can be quoted.
        pricingRules.push(nightRule(FOOTBALL), nightRule(CRICKET));
        Object.assign(policies, { advancePercent: 30, nightAdvancePercent: 100 });
    }, 180_000);
    beforeEach(async () => {
        await resetDb();
        setSport("Football", {});
        setSport("Cricket", {});
    });
    afterAll(stopDb);

    it.each([0, 20, 30, 50, 100])("a %i%% sport setting drives the quote", (pct) => {
        setSport("Football", { advancePercent: pct, nightAdvancePercent: pct });
        const q = quote(FOOTBALL, [new Date(cell(18))]);
        expect(q.advancePercent).toBe(pct);
        expect(q.advance).toBe(advanceAmount(q.total, pct));
        expect(q.balance).toBe(q.total - q.advance);
    });

    it("two sports at the same time use different percentages", () => {
        setSport("Football", { advancePercent: 50, nightAdvancePercent: 100 });
        setSport("Cricket", { advancePercent: 20, nightAdvancePercent: 40 });
        const f = quote(FOOTBALL, [new Date(cell(18))]);
        const c = quote(CRICKET, [new Date(cell(18))]);
        expect(f.advancePercent).toBe(50);
        expect(c.advancePercent).toBe(20);
        expect(f.advance).toBe(Math.round(f.total * 0.5));
        expect(c.advance).toBe(Math.round(c.total * 0.2));
    });

    it("night slots use the sport's own night percentage", () => {
        setSport("Football", { advancePercent: 50, nightAdvancePercent: 100 });
        setSport("Cricket", { advancePercent: 20, nightAdvancePercent: 40 });
        expect(quote(FOOTBALL, [new Date(cell(3))]).advancePercent).toBe(100);
        expect(quote(CRICKET, [new Date(cell(3))])).toMatchObject({ advancePercent: 40, advance: 800, balance: 1200 });
    });

    it("a sport with no setting of its own keeps the venue-wide policy (existing data)", () => {
        setSport("Cricket", {});
        expect(quote(CRICKET, [new Date(cell(18))]).advancePercent).toBe(30);
        expect(quote(CRICKET, [new Date(cell(3))]).advancePercent).toBe(100);
    });

    it("online booking at 50%: held until the sport's advance is paid", async () => {
        setSport("Football", { advancePercent: 50, nightAdvancePercent: 50 });
        const b = await createBooking(customer, { pitchId: FOOTBALL, cellStarts: [cell(18)], phone: "01711111111" });
        expect(b).toMatchObject({ bookingStatus: "PENDING_PAYMENT", paymentStatus: "NOT_STARTED", holdActive: true });
        expect(b.advanceAmount).toBe(Math.round(b.total * 0.5));
        expect(b.balanceAmount).toBe(b.total - b.advanceAmount);
        const saved = await BookingModel.findOne({ bookingCode: b.code }).lean<Booking>();
        expect(saved!.advancePercentSnapshot).toBe(50);
    });

    it("online booking at 100%: the full price is the advance", async () => {
        setSport("Football", { advancePercent: 100, nightAdvancePercent: 100 });
        const b = await createBooking(customer, { pitchId: FOOTBALL, cellStarts: [cell(19.5)], phone: "01711111111" });
        expect(b.advanceAmount).toBe(b.total);
        expect(b.balanceAmount).toBe(0);
    });

    it("online booking at 0%: confirmed at once, nothing online, whole total due at the venue", async () => {
        setSport("Cricket", { advancePercent: 0, nightAdvancePercent: 0 });
        const b = await createBooking(customer, { pitchId: CRICKET, cellStarts: [cell(18)], phone: "01711111111" });
        expect(b).toMatchObject({
            bookingStatus: "CONFIRMED", paymentStatus: "PARTIALLY_PAID", advanceAmount: 0, advancePaid: 0, holdActive: false,
        });
        expect(b.balanceDue).toBe(b.total);
        const saved = await BookingModel.findOne({ bookingCode: b.code }).lean<Booking>();
        expect(saved!.advancePercentSnapshot).toBe(0);
        const claims = await SlotClaimModel.find({ bookingId: saved!.id }).lean<{ state: string; expiresAt?: string }[]>();
        expect(claims.map((c) => c.state)).toEqual(["BOOKED"]);
        expect(claims[0].expiresAt).toBeUndefined();
        expect(await PaymentModel.countDocuments({ bookingId: saved!.id })).toBe(0);
        // Still confirmed later (it is not a hold that can expire).
        const later = await getBookingForUser(b.code, customer, new Date(Date.now() + 60 * 60_000));
        expect(later.bookingStatus).toBe("CONFIRMED");
    });

    it("walk-ins suggest the sport's own advance", async () => {
        setSport("Cricket", { advancePercent: 20, nightAdvancePercent: 20 });
        setSport("Football", { advancePercent: 0, nightAdvancePercent: 0 });
        expect((await quoteWalkIn(staff, CRICKET, [cell(22.5)])).advancePercent).toBe(20);
        expect(await quoteWalkIn(staff, FOOTBALL, [cell(22.5)])).toMatchObject({ advancePercent: 0, advance: 0 });
    });

    it("a saved booking keeps its advance after the sport's setting changes", async () => {
        setSport("Football", { advancePercent: 30, nightAdvancePercent: 30 });
        const b = await createBooking(customer, { pitchId: FOOTBALL, cellStarts: [cell(21)], phone: "01711111111" });
        setSport("Football", { advancePercent: 80, nightAdvancePercent: 80 });
        const again = await getBookingForUser(b.code, customer);
        expect(again.advanceAmount).toBe(b.advanceAmount);
        expect(again.advanceAmount).toBe(Math.round(b.total * 0.3));
    });

    it("Setup saves each sport's advance and shows the effective value for every sport", async () => {
        setSport("Football", {});
        setSport("Cricket", {});
        const before = await getSetupData(admin, new Date());
        // Old sports show the venue-wide value they fall back to; new sports start from it.
        expect(before.venue!.sportConfigs.find((s) => s.name === "Football")).toMatchObject({ advancePercent: 30, nightAdvancePercent: 100 });
        expect(before.defaultAdvance).toEqual({ advancePercent: 30, nightAdvancePercent: 100 });

        const input = branchUpdateSchema.parse({
            ...branches[0],
            sportConfigs: branches[0].sportConfigs.map((s) =>
                s.name === "Football" ? { ...s, advancePercent: 50, nightAdvancePercent: 100 }
                    : s.name === "Cricket" ? { ...s, advancePercent: 20, nightAdvancePercent: 20 }
                        : { ...s, advancePercent: 0, nightAdvancePercent: 0 }
            ),
            touchedSportIds: branches[0].sportConfigs.map((s) => s.id),
        });
        await updateBranch(admin, input);

        const after = await getSetupData(admin, new Date());
        const by = (n: string) => after.venue!.sportConfigs.find((s) => s.name === n);
        expect(by("Football")).toMatchObject({ advancePercent: 50, nightAdvancePercent: 100 });
        expect(by("Cricket")).toMatchObject({ advancePercent: 20, nightAdvancePercent: 20 });
        expect(by("Badminton")).toMatchObject({ advancePercent: 0, nightAdvancePercent: 0 });
        expect(quote(CRICKET, [new Date(cell(18))]).advancePercent).toBe(20);
        expect(quote(FOOTBALL, [new Date(cell(18))]).advancePercent).toBe(50);
    });

    /* ---------- Fixed-amount advance through the server quote and booking ---------- */

    it("a day fixed amount drives the quote", () => {
        setSport("Football", { advancePercent: 30, nightAdvancePercent: 100, advanceType: "FIXED", advanceFixedAmount: 200 });
        const q = quote(FOOTBALL, [new Date(cell(18))]);
        expect(q.total).toBeGreaterThan(200);
        expect(q).toMatchObject({ advanceType: "FIXED", advanceFixedAmount: 200, advancePercent: 0, advance: 200 });
        expect(q.balance).toBe(q.total - 200);
    });

    it.each([
        [500, 500, 1500],
        [5000, 2000, 0], // capped at the ৳2,000 night total
        [0, 0, 2000], // ৳0 = no advance
    ])("a night fixed ৳%i on a ৳2,000 slot → advance ৳%i, balance ৳%i", (fixed, advance, balance) => {
        setSport("Cricket", { advancePercent: 20, nightAdvancePercent: 40, nightAdvanceType: "FIXED", nightAdvanceFixedAmount: fixed });
        expect(quote(CRICKET, [new Date(cell(3))])).toMatchObject({ total: 2000, advanceType: "FIXED", advance, balance });
    });

    it("day and night keep their own mode: fixed night does not change the day percentage", () => {
        setSport("Cricket", { advancePercent: 20, nightAdvancePercent: 40, nightAdvanceType: "FIXED", nightAdvanceFixedAmount: 500 });
        const d = quote(CRICKET, [new Date(cell(18))]);
        expect(d).toMatchObject({ advanceType: "PERCENT", advanceFixedAmount: null, advancePercent: 20 });
        expect(d.advance).toBe(advanceAmount(d.total, 20));
        expect(quote(CRICKET, [new Date(cell(3))])).toMatchObject({ advanceType: "FIXED", advance: 500 });
    });

    it("the first slot decides day or night (Dhaka time)", () => {
        setSport("Cricket", { advancePercent: 50, nightAdvancePercent: 40, nightAdvanceType: "FIXED", nightAdvanceFixedAmount: 300 });
        // 4:30 AM (night) then 6:00 AM (day): the night rule applies to the whole booking.
        const n = quote(CRICKET, [new Date(cell(4.5)), new Date(cell(6))]);
        expect(n).toMatchObject({ advanceType: "FIXED", advance: 300 });
        expect(n.balance).toBe(n.total - 300);
        // Starting at 6:00 AM sharp is day: the day percentage applies.
        const d = quote(CRICKET, [new Date(cell(6)), new Date(cell(7.5))]);
        expect(d).toMatchObject({ advanceType: "PERCENT", advancePercent: 50 });
        expect(d.advance).toBe(advanceAmount(d.total, 50));
    });

    it("a sport with percentages only (no type saved) quotes exactly as before", () => {
        setSport("Football", { advancePercent: 30, nightAdvancePercent: 100 });
        const d = quote(FOOTBALL, [new Date(cell(18))]);
        expect(d).toMatchObject({ advanceType: "PERCENT", advanceFixedAmount: null, advancePercent: 30 });
        expect(d.advance).toBe(advanceAmount(d.total, 30));
        expect(quote(FOOTBALL, [new Date(cell(3))])).toMatchObject({ advanceType: "PERCENT", advancePercent: 100, advance: 2000, balance: 0 });
    });

    it("online booking with a fixed advance saves that amount and a FIXED snapshot", async () => {
        setSport("Football", { advancePercent: 30, nightAdvancePercent: 100, advanceType: "FIXED", advanceFixedAmount: 200 });
        const b = await createBooking(customer, { pitchId: FOOTBALL, cellStarts: [cell(18)], phone: "01711111111" });
        expect(b).toMatchObject({ bookingStatus: "PENDING_PAYMENT", paymentStatus: "NOT_STARTED", advanceAmount: 200 });
        expect(b.balanceAmount).toBe(b.total - 200);
        const saved = await BookingModel.findOne({ bookingCode: b.code }).lean<Booking>();
        expect(saved).toMatchObject({ advanceAmount: 200, advancePercentSnapshot: 0, advanceTypeSnapshot: "FIXED", advanceFixedSnapshot: 200 });
    });

    it("online booking with a percentage advance saves no fixed snapshot (records unchanged)", async () => {
        setSport("Football", { advancePercent: 50, nightAdvancePercent: 50 });
        const b = await createBooking(customer, { pitchId: FOOTBALL, cellStarts: [cell(19.5)], phone: "01711111111" });
        const saved = await BookingModel.findOne({ bookingCode: b.code }).lean<Booking>();
        expect(saved!.advancePercentSnapshot).toBe(50);
        expect(saved!.advanceTypeSnapshot).toBeUndefined();
        expect(saved!.advanceFixedSnapshot).toBeUndefined();
    });

    it("online booking with a fixed ৳0 advance is confirmed at once with nothing online", async () => {
        setSport("Cricket", { advancePercent: 20, nightAdvancePercent: 20, advanceType: "FIXED", advanceFixedAmount: 0 });
        const b = await createBooking(customer, { pitchId: CRICKET, cellStarts: [cell(18)], phone: "01711111111" });
        expect(b).toMatchObject({ bookingStatus: "CONFIRMED", paymentStatus: "PARTIALLY_PAID", advanceAmount: 0, holdActive: false });
        expect(b.balanceDue).toBe(b.total);
        const saved = await BookingModel.findOne({ bookingCode: b.code }).lean<Booking>();
        expect(await PaymentModel.countDocuments({ bookingId: saved!.id })).toBe(0);
    });

    it("walk-ins suggest the fixed amount, capped at the total", async () => {
        setSport("Cricket", { advancePercent: 20, nightAdvancePercent: 20, advanceType: "FIXED", advanceFixedAmount: 300 });
        expect(await quoteWalkIn(staff, CRICKET, [cell(22.5)])).toMatchObject({ advanceType: "FIXED", advanceFixedAmount: 300, advance: 300 });
        setSport("Cricket", { advancePercent: 20, nightAdvancePercent: 20, advanceType: "FIXED", advanceFixedAmount: 999_999 });
        const capped = await quoteWalkIn(staff, CRICKET, [cell(22.5)]);
        expect(capped.advance).toBe(capped.total);
    });
});
