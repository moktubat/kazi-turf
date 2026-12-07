// Sport-wise advance payment. Each sport in Setup → Venue carries its own advance
// percentage for day slots (6 AM–12 AM) and night slots (12 AM–6 AM), any whole
// number from 0 to 100. 0 = no advance: the whole price is paid at the venue.
// Either period may instead use a fixed taka amount (capped at the payable total).
//
// Sports saved before this setting existed have no percentages of their own; they
// keep using the venue-wide values from Policies (the old setting), so existing
// sports behave exactly as before until an admin changes them.
// Pure functions: shared by the server (quotes, bookings) and the browser (previews).
import type { Branch, Policies, SportConfig } from "@/types";

/** Slots STARTING in [00:00, 06:00) Dhaka time use the night percentage. */
export const NIGHT_START_MINUTES = 0;
export const NIGHT_END_MINUTES = 6 * 60;

export const MIN_ADVANCE_PERCENT = 0;
export const MAX_ADVANCE_PERCENT = 100;

// Each period (day / night) can instead take a FIXED taka amount, e.g. ৳200. The
// amount is whole taka, 0 = no advance, and is capped at the booking's payable total
// when applied. A sport with no type saved (all sports saved before this existed)
// is PERCENT, so existing settings behave exactly as before.
export type AdvanceType = "PERCENT" | "FIXED";
export const MIN_ADVANCE_FIXED = 0;
export const MAX_ADVANCE_FIXED = 1_000_000;

export interface SportAdvance {
    /** 6 AM–12 AM. */
    advancePercent: number;
    /** 12 AM–6 AM. */
    nightAdvancePercent: number;
    /** Day mode. Absent = PERCENT. Present only when a fixed amount applies. */
    advanceType?: AdvanceType;
    /** Day fixed amount in whole taka (used when advanceType is FIXED). */
    advanceFixedAmount?: number;
    /** Night mode. Absent = PERCENT. Present only when a fixed amount applies. */
    nightAdvanceType?: AdvanceType;
    /** Night fixed amount in whole taka (used when nightAdvanceType is FIXED). */
    nightAdvanceFixedAmount?: number;
}

/** The advance rule for one booking: a percentage of the total, or a fixed taka amount. */
export interface AdvanceRule {
    type: AdvanceType;
    /** Whole percent 0–100 (PERCENT) or whole taka (FIXED). */
    value: number;
}

type Fallback = Pick<Policies, "advancePercent"> & { nightAdvancePercent?: number | null };

export function isValidAdvancePercent(n: unknown): n is number {
    return typeof n === "number" && Number.isInteger(n) && n >= MIN_ADVANCE_PERCENT && n <= MAX_ADVANCE_PERCENT;
}

export function isValidAdvanceFixed(n: unknown): n is number {
    return typeof n === "number" && Number.isInteger(n) && n >= MIN_ADVANCE_FIXED && n <= MAX_ADVANCE_FIXED;
}

export function isNightStart(minutesOfDay: number): boolean {
    return minutesOfDay >= NIGHT_START_MINUTES && minutesOfDay < NIGHT_END_MINUTES;
}

/** The sport's config on this branch, matched by display name (pitches store the name). */
export function sportConfigFor(branch: Pick<Branch, "sportConfigs"> | null | undefined, sport: string): SportConfig | undefined {
    const want = sport.trim().toLowerCase();
    return (branch?.sportConfigs ?? []).find((s) => s.name.trim().toLowerCase() === want || s.id === want);
}

/**
 * A sport's day / night advance; missing percentages fall back to the venue-wide policy.
 * A period is FIXED only when its type is "FIXED" and a valid amount is saved; anything
 * else is PERCENT, and the fixed fields are left out (percentage-only settings come out
 * exactly as they always have).
 */
export function sportAdvance(cfg: Partial<SportAdvance> | null | undefined, fallback: Fallback): SportAdvance {
    const day = isValidAdvancePercent(cfg?.advancePercent) ? cfg.advancePercent : fallback.advancePercent;
    const fbNight = isValidAdvancePercent(fallback.nightAdvancePercent) ? fallback.nightAdvancePercent : 100;
    const night = isValidAdvancePercent(cfg?.nightAdvancePercent) ? cfg.nightAdvancePercent : fbNight;
    const out: SportAdvance = { advancePercent: day, nightAdvancePercent: night };
    if (cfg?.advanceType === "FIXED" && isValidAdvanceFixed(cfg.advanceFixedAmount)) {
        out.advanceType = "FIXED";
        out.advanceFixedAmount = cfg.advanceFixedAmount;
    }
    if (cfg?.nightAdvanceType === "FIXED" && isValidAdvanceFixed(cfg.nightAdvanceFixedAmount)) {
        out.nightAdvanceType = "FIXED";
        out.nightAdvanceFixedAmount = cfg.nightAdvanceFixedAmount;
    }
    return out;
}

/** The percentage for a booking whose first slot starts at `startMinutes` (Dhaka). */
export function advancePercentAt(adv: SportAdvance, startMinutes: number): number {
    return isNightStart(startMinutes) ? adv.nightAdvancePercent : adv.advancePercent;
}

/** The day or night rule (percentage or fixed amount) for a booking starting at `startMinutes` (Dhaka). */
export function advanceRuleAt(adv: SportAdvance, startMinutes: number): AdvanceRule {
    if (isNightStart(startMinutes)) {
        return adv.nightAdvanceType === "FIXED" && isValidAdvanceFixed(adv.nightAdvanceFixedAmount)
            ? { type: "FIXED", value: adv.nightAdvanceFixedAmount }
            : { type: "PERCENT", value: adv.nightAdvancePercent };
    }
    return adv.advanceType === "FIXED" && isValidAdvanceFixed(adv.advanceFixedAmount)
        ? { type: "FIXED", value: adv.advanceFixedAmount }
        : { type: "PERCENT", value: adv.advancePercent };
}

/**
 * Advance in whole taka for a rule. PERCENT works exactly like advanceAmount. FIXED is
 * the configured amount, never more than the payable total; ৳0 means no advance.
 */
export function advanceDue(total: number, rule: AdvanceRule): number {
    if (rule.type === "FIXED") {
        if (!(total > 0) || !(rule.value > 0)) return 0;
        return Math.min(total, Math.round(rule.value));
    }
    return advanceAmount(total, rule.value);
}

/**
 * Advance in whole taka. 0% is ৳0 (nothing online). Any other percentage takes at
 * least ৳1 so a low one never rounds a required advance down to nothing, and never
 * more than the total.
 */
export function advanceAmount(total: number, percent: number): number {
    if (!(total > 0) || !(percent > 0)) return 0;
    return Math.min(total, Math.max(1, Math.round((total * percent) / 100)));
}

/** Time windows as shown on admin screens and customer copy. */
export const DAY_WINDOW_LABEL = "6 AM–12 AM";
export const NIGHT_WINDOW_LABEL = "12 AM–6 AM";

function percentText(n: number): string {
    if (n <= 0) return "no advance";
    if (n >= 100) return "100%, the full price";
    return `${n}%`;
}

/** "30%", "no advance", "৳200 (or the full price if less)". */
export function advanceRuleText(rule: AdvanceRule): string {
    if (rule.type === "PERCENT") return percentText(rule.value);
    if (rule.value <= 0) return "no advance";
    return `৳${rule.value.toLocaleString("en-US")} (or the full price if less)`;
}

/** Short label for summaries: "30%" or "৳200". */
export function advanceRuleShort(rule: AdvanceRule): string {
    return rule.type === "PERCENT" ? `${rule.value}%` : `৳${rule.value.toLocaleString("en-US")}`;
}

/**
 * One customer-facing line per active sport, from the live settings, e.g.
 * "Football: 30% (slots starting 12 AM–6 AM: 100%, the full price)", "Table Tennis: no advance".
 */
export function sportAdvanceLines(branch: Pick<Branch, "sportConfigs"> | null | undefined, fallback: Fallback): string[] {
    return (branch?.sportConfigs ?? [])
        .filter((s) => s.active && s.name.trim())
        .map((s) => {
            const adv = sportAdvance(s, fallback);
            const dayRule = advanceRuleAt(adv, NIGHT_END_MINUTES); // 6 AM = day
            const nightRule = advanceRuleAt(adv, NIGHT_START_MINUTES);
            const night = nightRule.type !== dayRule.type || nightRule.value !== dayRule.value
                ? ` (slots starting ${NIGHT_WINDOW_LABEL}: ${advanceRuleText(nightRule)})`
                : "";
            return `${s.name}: ${advanceRuleText(dayRule)}${night}`;
        });
}
