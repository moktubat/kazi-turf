// The shape of one persisted bKash API log document (bkash_api_logs) as the export reads it.
// Kept separate from the mongoose model so the formatter and routes stay model-independent.
export interface BkashApiLog {
    id: string;
    correlationId: string;
    operation: string; // API path, e.g. /tokenized-checkout/payment/create
    provider: "BKASH";
    event: "response" | "error";
    ok: boolean;
    httpStatus?: number;
    bookingRef?: string;
    invoice?: string;
    paymentId?: string;
    body?: unknown; // sanitized response body (secrets redacted)
    message?: string; // transport error text
    ts: string; // ISO timestamp of the response
}
