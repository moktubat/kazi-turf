// OWNER-APPROVED refund policy (KAZI SPORTS ARENA, confirmed 2026-12-04). This module is
// the SINGLE SOURCE OF TRUTH for refund rules: the backend calculation (refund review,
// calculateEligibleRefund) and the customer-facing Refund Policy page both read from
// here, so the percentages shown to customers can never drift from the ones applied to
// money. Pure functions and constants only — no server-only imports — so the browser
// (legal page) and the server (refund service) can both use it.
//
// The approved rules:
//   Customer cancellation — 48 hours or more before the booked slot: 100% refund.
//                           24 hours or more but less than 48 hours: 50% refund.
//                           Less than 24 hours before the booked slot: 0% refund.
//                           No-show: 0% refund.
//   Cancellation by KAZI SPORTS ARENA — 100% of the amount actually paid.
// Boundaries are explicit: exactly 48 hours = 100%, exactly 24 hours = 50%.
//
// Refunds always apply to money ACTUALLY PAID (the verified bKash advance / collected
// payments). Unpaid balances are never refunded — the caller passes the collected amount
// as the base; this module never computes a refund on the booking total.

/** Customer cancellation 48 hours or more before the slot: 100% refund. */
export const FULL_REFUND_MIN_HOURS = 48;
/** Customer cancellation 24 hours or more (but under 48) before the slot: 50% refund. */
export const HALF_REFUND_MIN_HOURS = 24;
export const FULL_REFUND_PERCENT = 100;
export const HALF_REFUND_PERCENT = 50;
export const NO_REFUND_PERCENT = 0;
/** Cancellation by the venue itself always refunds everything actually paid. */
export const MANAGEMENT_CANCEL_PERCENT = 100;
/** A no-show (or a cancellation request that arrives at/after slot start) refunds nothing. */
export const NO_SHOW_PERCENT = 0;

export type RefundTier = "MANAGEMENT_CANCEL" | "FULL" | "HALF" | "NONE" | "NO_SHOW";

export interface RefundCalc {
    /** 0 | 50 | 100 — the approved percentage for the tier. */
    percent: number;
    tier: RefundTier;
    /** Human-readable rule as applied, stored in the refund audit record. */
    rule: string;
    /** The base the percent was applied to: money actually received, never the unpaid balance. */
    base: number;
    /** base × percent / 100, rounded to whole taka (all booking money is whole taka). */
    amount: number;
    /** The slot start the calculation was measured against (earliest slot), UTC ISO. */
    slotStart: string | null;
    /** Hours between the request and that slot start; negative = after the slot started. */
    hoursBeforeSlot: number | null;
}

const HOUR_MS = 3_600_000;

/** Parse a UTC ISO instant; null when missing or not a real date. */
function parseIso(value: string | undefined | null): Date | null {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * The slot the calculation is measured against: the EARLIEST booked slot start.
 * Cancellations in this system always cancel the whole booking (never a single slot of
 * a multi-slot booking), so the first slot to start is the affected one. Per-slot refund
 * allocation is deliberately NOT invented: if partial-slot cancellation is ever added,
 * the payment-allocation rule must be defined first.
 */
export function earliestSlotStart(slotStarts: string[]): string | null {
    const times = (slotStarts ?? []).map(parseIso).filter((d): d is Date => d !== null);
    if (times.length === 0) return null;
    return new Date(Math.min(...times.map((d) => d.getTime()))).toISOString();
}

/**
 * Hours between the cancellation request and the slot start (slot − request). Positive =
 * before the slot, 0 = exactly at slot start, negative = after it started. Exactly 48 →
 * 48, exactly 24 → 24, so the boundary rules below apply deterministically.
 */
export function hoursBeforeSlot(slotStartIso: string, requestedAtIso: string): number | null {
    const slot = parseIso(slotStartIso);
    const asked = parseIso(requestedAtIso);
    if (!slot || !asked) return null;
    return (slot.getTime() - asked.getTime()) / HOUR_MS;
}

/** Tier for a customer cancellation measured in hours before the slot start. */
export function refundTierForHours(hoursBefore: number): Exclude<RefundTier, "MANAGEMENT_CANCEL" | "NO_SHOW"> {
    if (hoursBefore >= FULL_REFUND_MIN_HOURS) return "FULL";
    if (hoursBefore >= HALF_REFUND_MIN_HOURS) return "HALF";
    return "NONE";
}

const TIER_PERCENT: Record<RefundTier, number> = {
    MANAGEMENT_CANCEL: MANAGEMENT_CANCEL_PERCENT,
    FULL: FULL_REFUND_PERCENT,
    HALF: HALF_REFUND_PERCENT,
    NONE: NO_REFUND_PERCENT,
    NO_SHOW: NO_SHOW_PERCENT,
};

const TIER_RULE: Record<RefundTier, string> = {
    MANAGEMENT_CANCEL: "Cancelled by KAZI SPORTS ARENA — 100% refund of the amount actually paid",
    FULL: `Cancelled ${FULL_REFUND_MIN_HOURS} hours or more before the slot — 100% refund`,
    HALF: `Cancelled ${HALF_REFUND_MIN_HOURS}–${FULL_REFUND_MIN_HOURS} hours before the slot — 50% refund`,
    NONE: `Cancelled less than ${HALF_REFUND_MIN_HOURS} hours before the slot — 0% refund`,
    NO_SHOW: "No-show (no cancellation before the slot started) — 0% refund",
};

export const refundPercentForTier = (tier: RefundTier) => TIER_PERCENT[tier];
export const refundRuleForTier = (tier: RefundTier) => TIER_RULE[tier];

/**
 * The deterministic refund calculation behind a refund review. Always explains itself:
 * percent, tier, base, rounded amount, the slot it measured against and the exact rule.
 * Returns null only when the facts cannot be interpreted at all (no valid slot time or
 * request time for a customer cancellation) — then the admin decides manually, exactly
 * as before this module existed.
 */
export function calculateRefund(input: {
    slotStarts: string[];
    requestedAt: string;
    /** Money actually received on the booking (verified payments). Never the unpaid balance. */
    collectedAmount: number;
    /** True when the venue itself cancelled (no customer CANCEL request): 100%. */
    managementCancelled?: boolean;
    /** True when the customer never showed up: 0%. A request at/after slot start also is. */
    noShow?: boolean;
}): RefundCalc | null {
    const base = Number.isFinite(input.collectedAmount) ? Math.max(0, input.collectedAmount) : 0;

    // Venue cancellation wins: 100% regardless of timing, even without slot times.
    if (input.managementCancelled) return finish("MANAGEMENT_CANCEL", base, null, null);

    const slotStart = earliestSlotStart(input.slotStarts);
    const hours = slotStart ? hoursBeforeSlot(slotStart, input.requestedAt) : null;

    if (input.noShow) return finish("NO_SHOW", base, slotStart, hours);
    // A cancellation request that arrives at or after the slot start is a no-show.
    if (hours !== null && hours <= 0) return finish("NO_SHOW", base, slotStart, hours);

    if (slotStart === null || hours === null) return null; // cannot interpret: manual decision
    return finish(refundTierForHours(hours), base, slotStart, hours);
}

function finish(tier: RefundTier, base: number, slotStart: string | null, hours: number | null): RefundCalc {
    const percent = TIER_PERCENT[tier];
    return {
        percent,
        tier,
        rule: TIER_RULE[tier],
        base,
        amount: Math.round((base * percent) / 100),
        slotStart,
        hoursBeforeSlot: hours,
    };
}

// ---- Customer-facing wording (the Refund Policy page reads the SAME constants) ----

export const APPROVED_REFUND_TIERS: { when: string; outcome: string }[] = [
    {
        when: `You cancel ${FULL_REFUND_MIN_HOURS} hours or more before the slot starts`,
        outcome: `${FULL_REFUND_PERCENT}% refund of what you paid`,
    },
    {
        when: `You cancel ${HALF_REFUND_MIN_HOURS} to ${FULL_REFUND_MIN_HOURS} hours before the slot starts`,
        outcome: `${HALF_REFUND_PERCENT}% refund of what you paid`,
    },
    {
        when: `You cancel less than ${HALF_REFUND_MIN_HOURS} hours before the slot starts`,
        outcome: "no refund",
    },
];

export const REFUND_NO_SHOW_LINE =
    "If you do not arrive for your booked slot (no-show), no refund is due.";

export const REFUND_VENUE_CANCEL_LINE = `If we cancel your booking, the full amount you actually paid (${MANAGEMENT_CANCEL_PERCENT}%) is refunded.`;

export const REFUND_PAID_ONLY_LINE =
    "Refunds apply only to money you have actually paid. An unpaid balance is never refunded.";