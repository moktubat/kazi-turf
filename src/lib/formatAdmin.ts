import { site } from "@/data/site";
import type { PaymentDto } from "@/types/admin";

/**
 * The bKash transaction IDs (trxID) of a booking's SUCCESSFUL bKash payments, oldest first.
 * Cash payments, unverified/failed attempts and the bKash paymentID are never included, so a
 * counter booking (or a legacy row without a stored trxID) yields an empty list.
 */
export function bkashTrxIds(payments: Pick<PaymentDto, "provider" | "status" | "reference">[]): string[] {
    return payments.filter((p) => p.provider === "BKASH" && p.status === "SUCCESS" && !!p.reference).map((p) => p.reference!);
}

/** ISO timestamp → "4 Nov, 7:30 PM" (Asia/Dhaka, 12-hour). */
export function formatDateTime(iso: string): string {
    return new Intl.DateTimeFormat("en-US", {
        timeZone: site.timezone,
        day: "numeric",
        month: "short",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
    }).format(new Date(iso));
}