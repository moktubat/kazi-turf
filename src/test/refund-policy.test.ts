// The OWNER-APPROVED refund policy as a pure module (src/lib/refund-policy.ts): boundary
// times, the no-show and management-cancellation rules, rounding, multi-slot handling and
// the guarantee that refunds are computed on money actually paid — never on unpaid
// balances. Also guards the legal page: the Refund Policy must show the SAME approved
// percentages the backend applies, and must not promise a processing timeline that was
// never approved. No database: everything here is deterministic by design.
import { describe, expect, it } from "vitest";
import {
    APPROVED_REFUND_TIERS,
    HALF_REFUND_MIN_HOURS,
    FULL_REFUND_MIN_HOURS,
    REFUND_NO_SHOW_LINE,
    REFUND_PAID_ONLY_LINE,
    REFUND_VENUE_CANCEL_LINE,
    calculateRefund,
    earliestSlotStart,
    hoursBeforeSlot,
    refundPercentForTier,
    refundRuleForTier,
    refundTierForHours,
} from "@/lib/refund-policy";
import { getLegalDocs, hasRefundRules, refundConfig, type RefundView } from "@/data/legal";

const NOW = "2026-12-04T10:00:00.000Z";
const at = (hoursFromNow: number) => new Date(new Date(NOW).getTime() + hoursFromNow * 3_600_000).toISOString();

const cancel = (over: Partial<Parameters<typeof calculateRefund>[0]> = {}) =>
    calculateRefund({ slotStarts: [at(72)], requestedAt: NOW, collectedAmount: 500, ...over });

describe("customer cancellation time windows (owner-approved boundaries)", () => {
    it("exactly 48 hours before the slot → 100%", () => {
        const r = cancel({ slotStarts: [at(FULL_REFUND_MIN_HOURS)] });
        expect(r?.percent).toBe(100);
        expect(r?.tier).toBe("FULL");
        expect(r?.amount).toBe(500);
        expect(r?.hoursBeforeSlot).toBeCloseTo(48, 6);
    });

    it("more than 48 hours → 100%", () => {
        const r = cancel({ slotStarts: [at(48.5)] });
        expect(r?.percent).toBe(100);
        expect(r?.tier).toBe("FULL");
    });

    it("exactly 24 hours → 50%", () => {
        const r = cancel({ slotStarts: [at(HALF_REFUND_MIN_HOURS)] });
        expect(r?.percent).toBe(50);
        expect(r?.tier).toBe("HALF");
        expect(r?.amount).toBe(250);
        expect(r?.hoursBeforeSlot).toBeCloseTo(24, 6);
    });

    it("between 24 and 48 hours → 50%", () => {
        const r = cancel({ slotStarts: [at(25)] });
        expect(r?.percent).toBe(50);
        const edge = cancel({ slotStarts: [at(48 - 1 / 60)] }); // one minute short of 48h
        expect(edge?.percent).toBe(50);
    });

    it("less than 24 hours → 0%", () => {
        const r = cancel({ slotStarts: [at(24 - 1 / 60)] }); // one minute short of 24h
        expect(r?.percent).toBe(0);
        expect(r?.tier).toBe("NONE");
        expect(r?.amount).toBe(0);

        const minute = cancel({ slotStarts: [at(1)] });
        expect(minute?.percent).toBe(0);
    });

    it("a request at or after the slot start is a no-show → 0%", () => {
        const atStart = cancel({ slotStarts: [at(0)] });
        expect(atStart?.tier).toBe("NO_SHOW");
        expect(atStart?.percent).toBe(0);

        const after = cancel({ slotStarts: [at(-2)] });
        expect(after?.tier).toBe("NO_SHOW");
        expect(after?.percent).toBe(0);
        expect(after?.hoursBeforeSlot).toBeLessThan(0);
    });

    it("an explicit no-show flag forces 0% no matter how far ahead the slot is", () => {
        const r = cancel({ noShow: true }); // slot 72h ahead
        expect(r?.tier).toBe("NO_SHOW");
        expect(r?.percent).toBe(0);
        expect(r?.amount).toBe(0);
    });
});

describe("cancellation by KAZI SPORTS ARENA", () => {
    it("management cancellation → 100% of what was actually paid", () => {
        const r = cancel({ managementCancelled: true }); // 72h ahead
        expect(r?.percent).toBe(100);
        expect(r?.tier).toBe("MANAGEMENT_CANCEL");
        expect(r?.amount).toBe(500);
    });

    it("management cancellation is 100% even at the last minute or without slot times", () => {
        expect(cancel({ managementCancelled: true, slotStarts: [at(0.5)] })?.percent).toBe(100);
        const noSlots = calculateRefund({ slotStarts: [], requestedAt: NOW, collectedAmount: 500, managementCancelled: true });
        expect(noSlots?.percent).toBe(100);
        expect(noSlots?.amount).toBe(500);
        expect(noSlots?.slotStart).toBeNull();
    });
});

describe("the refund base: money actually paid, never unpaid amounts", () => {
    it("applies the percentage to the collected amount, not the booking total", () => {
        // Booking total would be 1000, but only 250 was actually received (advance).
        const r = calculateRefund({ slotStarts: [at(72)], requestedAt: NOW, collectedAmount: 250 });
        expect(r?.base).toBe(250);
        expect(r?.amount).toBe(250); // 100% of what was PAID
    });

    it("never pays out on unpaid balances: collected 0 → refund 0", () => {
        const r = calculateRefund({ slotStarts: [at(72)], requestedAt: NOW, collectedAmount: 0 });
        expect(r?.base).toBe(0);
        expect(r?.amount).toBe(0);
    });

    it("partial advance: 50% of a 501 advance rounds to whole taka", () => {
        const r = calculateRefund({ slotStarts: [at(30)], requestedAt: NOW, collectedAmount: 501 });
        expect(r?.percent).toBe(50);
        expect(r?.amount).toBe(251); // Math.round(250.5)
    });

    it("a duplicate payment (both collected) refunds the full money received once", () => {
        // Two SUCCESS payments of 300 summed by the caller: the base is 600, one refund.
        const r = calculateRefund({ slotStarts: [at(72)], requestedAt: NOW, collectedAmount: 600 });
        expect(r?.amount).toBe(600);
    });

    it("advance plus counter payment: the caller chooses the base — the calculator never invents one", () => {
        // bKash advance 300 + cash balance 700 collected at the counter = 1000 paid.
        // Whatever base the caller passes is what is refunded; the module never guesses.
        const bkashOnly = calculateRefund({ slotStarts: [at(72)], requestedAt: NOW, collectedAmount: 300 });
        expect(bkashOnly?.amount).toBe(300);
        const allPaid = calculateRefund({ slotStarts: [at(72)], requestedAt: NOW, collectedAmount: 1000 });
        expect(allPaid?.amount).toBe(1000);
    });
});

describe("multi-slot bookings", () => {
    it("the earliest slot start governs, whatever order the slots arrive in", () => {
        const r = cancel({ slotStarts: [at(100), at(72), at(120)] });
        expect(r?.slotStart).toBe(at(72));
        expect(r?.percent).toBe(100);
    });

    it("a late request measured against the FIRST slot of a multi-slot booking", () => {
        const r = cancel({ slotStarts: [at(10), at(34)] }); // first slot in 10h, second in 34h
        expect(r?.slotStart).toBe(at(10));
        expect(r?.percent).toBe(0); // less than 24h before the first slot
    });

    it("per-slot refund allocation is NOT invented: whole booking only, documented", () => {
        // Cancellations in this system cancel the whole booking; the refund is computed on
        // booking-level collected money. If per-slot allocation is ever needed, the rule
        // must be defined first — the calculator does not guess one.
        const r = cancel({ slotStarts: [at(72), at(96)] });
        expect(r?.amount).toBe(500); // full collected amount, one refund record
    });
});

describe("deterministic, explainable results", () => {
    it("unusable facts return null (manual decision), never a made-up amount", () => {
        expect(calculateRefund({ slotStarts: [], requestedAt: NOW, collectedAmount: 500 })).toBeNull();
        expect(calculateRefund({ slotStarts: ["not-a-date"], requestedAt: NOW, collectedAmount: 500 })).toBeNull();
        expect(calculateRefund({ slotStarts: [at(72)], requestedAt: "also not a date", collectedAmount: 500 })).toBeNull();
    });

    it("same facts → same result, including the stored rule text", () => {
        const a = cancel();
        const b = cancel();
        expect(a).toEqual(b);
        expect(a?.rule).toBe(refundRuleForTier("FULL"));
        expect(a?.percent).toBe(refundPercentForTier("FULL"));
    });

    it("hoursBeforeSlot measures slot − request in plain UTC hours", () => {
        expect(hoursBeforeSlot(at(72), NOW)).toBeCloseTo(72, 6);
        expect(hoursBeforeSlot(at(-1), NOW)).toBe(-1);
        expect(hoursBeforeSlot("bad", NOW)).toBeNull();
    });

    it("earliestSlotStart ignores invalid entries", () => {
        expect(earliestSlotStart(["nope", at(72), ""])).toBe(at(72));
        expect(earliestSlotStart([])).toBeNull();
    });

    it("tier helper agrees with the calculator at the exact boundaries", () => {
        expect(refundTierForHours(48)).toBe("FULL");
        expect(refundTierForHours(24)).toBe("HALF");
        expect(refundTierForHours(23.999)).toBe("NONE");
    });
});

describe("legal page and backend use the SAME approved policy", () => {
    it("the customer-facing tier lines carry exactly the approved percentages", () => {
        expect(APPROVED_REFUND_TIERS).toHaveLength(3);
        expect(APPROVED_REFUND_TIERS[0].outcome).toContain("100%");
        expect(APPROVED_REFUND_TIERS[1].outcome).toContain("50%");
        expect(APPROVED_REFUND_TIERS[2].outcome).toContain("no refund");
        expect(APPROVED_REFUND_TIERS[0].when).toContain("48 hours or more");
        expect(APPROVED_REFUND_TIERS[1].when).toContain("24 to 48 hours");
        expect(APPROVED_REFUND_TIERS[2].when).toContain("less than 24 hours");
    });

    it("refundConfig is seeded from the approved tiers, so a fresh install shows them", () => {
        expect(refundConfig.tiers).toEqual(APPROVED_REFUND_TIERS);
        expect(hasRefundRules({ tiers: refundConfig.tiers, method: "", timing: "", exceptions: [] })).toBe(true);
    });

    it("the Refund Policy page renders the approved tiers, no-show rule and venue-cancel rule", () => {
        const view: RefundView = { tiers: refundConfig.tiers, method: "", timing: "", exceptions: [] };
        const refund = getLegalDocs(view).find((d) => d.id === "refund")!;
        const amounts = refund.sections.find((s) => s.heading === "Cancellation and refund amounts");
        expect(amounts?.bullets).toBeDefined();
        expect(amounts!.bullets!.slice(0, 3)).toEqual(view.tiers.map((t) => `${t.when}: ${t.outcome}`));
        expect(amounts!.bullets).toContain(REFUND_NO_SHOW_LINE);
        const venueSection = refund.sections.find((s) => s.heading === "If we cancel your booking");
        expect(venueSection?.paragraphs?.[0]).toContain("100%");
        expect(venueSection?.paragraphs?.[0]).toBe(REFUND_VENUE_CANCEL_LINE + " The money you paid is marked for refund and our team contacts you to arrange it.");
        const what = refund.sections.find((s) => s.heading === "What can be refunded");
        expect(what?.bullets?.some((b) => b.includes("actually paid"))).toBe(true);
    });

    it("no unapproved processing timeline is promised anywhere on the page", () => {
        const view: RefundView = { tiers: refundConfig.tiers, method: "", timing: "", exceptions: [] };
        const refund = getLegalDocs(view).find((d) => d.id === "refund")!;
        const text = JSON.stringify(refund);
        expect(text.toLowerCase()).not.toContain("working day");
        expect(text.toLowerCase()).not.toContain("7-10");
        expect(text.toLowerCase()).not.toContain("7–10");
        // With no approved method/timing, the wording stays accurate and generic.
        const paid = refund.sections.find((s) => s.heading === "How refunds are paid");
        expect(paid?.paragraphs?.[0]).toContain("our team tells you how and when it will be paid");
    });

    it("the paid-only rule is stated on the page and in the policy module alike", () => {
        const view: RefundView = { tiers: refundConfig.tiers, method: "", timing: "", exceptions: [] };
        const refund = getLegalDocs(view).find((d) => d.id === "refund")!;
        const text = JSON.stringify(refund);
        expect(text).toContain("actually paid");
        expect(REFUND_PAID_ONLY_LINE).toContain("actually paid");
    });
});