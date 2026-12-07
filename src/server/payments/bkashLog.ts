// bKash API event logging: persists one MongoDB record per API response/error event to the
// bkash_api_logs collection (see persistBkashApiLog below). There is deliberately NO file-based
// transaction logging: the backend never creates a `logs` folder and never writes transaction
// data files.
//
// Safety rules:
// - Secrets are REDACTED before persisting (passwords, app secret, tokens, signatures).
//   Payment IDs, trxIDs, amounts and statuses stay readable.
// - Logging never throws and never blocks the payment: failures fall back to console.warn.
// - On by default against the sandbox; OFF against the live gateway and in tests unless
//   BKASH_LOG=true. Set BKASH_LOG=false to force off.
import "server-only";
import { randomUUID } from "node:crypto";

// "payer" covers payerAccount / payerReference (the customer's wallet number and the phone
// we sent as payerReference — both personal data bKash QC must NOT receive in clear).
// "username" is the merchant portal username (a phone number).
// "msisdn" / "phone" / "mobile" cover the customer's wallet number in any response field
// (customerMsisdn, msisdn, payerMsisdn, customerPhone, mobileNumber, phone_number, …).
const SENSITIVE_KEY = /passwo?rd|secret|token|authorization|signature|hash|pin|credential|app[-_]?key|payer|wallet|username|msisdn|phone|mobile/i;
const REDACTED = "[REDACTED]";

// URL query parameters that carry credentials/signatures — the values are stripped, the
// correlation parameter (paymentId) stays so the QC log remains usable.
const URL_SECRET_PARAM = /hash|signature|token/i;

/** Deep redaction: sensitive KEYS lose their value wherever they appear in the tree. */
export function maskPayload(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(maskPayload);
    if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] = SENSITIVE_KEY.test(k) ? REDACTED : maskPayload(v);
        }
        return out;
    }
    if (typeof value === "string") {
        // A checkout URL keeps its shape but loses its hash/signature/token parameters.
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
            try {
                const u = new URL(value);
                for (const p of [...u.searchParams.keys()]) if (URL_SECRET_PARAM.test(p)) u.searchParams.delete(p);
                return u.toString();
            } catch {
                return REDACTED; // unparseable URL-shaped string: do not risk it
            }
        }
        if (value.length > 500) return `${value.slice(0, 120)}…[truncated ${value.length} chars]`;
        return value;
    }
    return value;
}

export function loggingEnabled(baseUrl?: string): boolean {
    if (process.env.NODE_ENV === "test") return process.env.BKASH_LOG === "true";
    const flag = process.env.BKASH_LOG?.toLowerCase();
    if (flag === "true") return true;
    if (flag === "false") return false;
    // Default: sandbox only (QC phase). Live traffic is not persisted.
    return !!baseUrl?.includes("sandbox");
}

export interface BkashLogEvent {
    event: "request" | "response" | "error" | "callback";
    api: string; // e.g. "/tokenized-checkout/payment/create" or "callback"
    ts?: string;
    httpStatus?: number;
    durationMs?: number;
    headers?: Record<string, string>;
    body?: unknown;
    message?: string;
}

/** Correlation context threaded from the payment flow: ties grant → create → execute together. */
export interface BkashCallCtx {
    /** Our payment record's UUID (the attempt), or another stable id when no payment exists yet. */
    correlationId?: string;
    bookingRef?: string; // booking code, when the caller knows it
    invoice?: string; // merchantInvoiceNumber of the attempt
    paymentId?: string; // bKash paymentID, when already known
    /** Random issuance reference of the access token (never the token itself): set on the
     *  grant/refresh call that issued it and on every call that used it, so the export can show
     *  the ORIGINAL grant response next to a payment that reused the cached token. */
    tokenRef?: string;
    /** On a refresh call: the issuance reference of the token being replaced. */
    parentTokenRef?: string;
}

const paymentIdOf = (body: unknown): string | undefined => {
    if (!body || typeof body !== "object") return undefined;
    const b = body as Record<string, unknown>;
    return (typeof b.paymentId === "string" && b.paymentId) || (typeof b.paymentID === "string" && b.paymentID) || undefined;
};

/* ---------- MongoDB persistence (bkash_api_logs) ----------
   Gate: sandbox by default, BKASH_LOG=true to force. Only response and error events are
   persisted — the request bodies carry the credentials. Fire-and-forget: a failing write
   logs a warning and never touches the payment flow. */

const pendingLogWrites: Promise<unknown>[] = [];

/** Resolves after every fire-and-forget Mongo log write has settled (tests use this). */
export function awaitBkashApiLogWrites(): Promise<PromiseSettledResult<unknown>[]> {
    const all = Promise.allSettled(pendingLogWrites);
    pendingLogWrites.length = 0;
    return all;
}

async function persistBkashApiLog(e: BkashLogEvent, ctx: BkashCallCtx | undefined): Promise<void> {
    try {
        // Dynamic imports: no cycle at load time, and a DB-less process just skips persistence.
        const [{ connectDb }, { BkashApiLogModel }] = await Promise.all([
            import("@/server/db/connect"),
            import("@/models"),
        ]);
        await connectDb();
        await BkashApiLogModel.create({
            id: randomUUID(),
            correlationId: ctx?.correlationId ?? "unattributed",
            operation: e.api,
            provider: "BKASH",
            event: e.event === "error" ? "error" : "response",
            ok: e.event === "response" && typeof e.httpStatus === "number" && e.httpStatus >= 200 && e.httpStatus < 300,
            httpStatus: e.httpStatus,
            bookingRef: ctx?.bookingRef,
            invoice: ctx?.invoice,
            paymentId: ctx?.paymentId ?? paymentIdOf(e.body),
            tokenRef: ctx?.tokenRef,
            parentTokenRef: ctx?.parentTokenRef,
            body: maskPayload(e.body),
            message: e.message,
            ts: new Date().toISOString(),
        });
    } catch (err) {
        console.warn("[bkash] could not persist API log:", err instanceof Error ? err.message : err);
    }
}

/** Fire-and-forget MongoDB persistence. Never throws; errors are visible in the server console. */
export function logBkash(e: BkashLogEvent, baseUrl?: string, ctx?: BkashCallCtx): void {
    if (!loggingEnabled(baseUrl)) return;

    // Persistent copy for the Super-Admin export: responses and transport errors only.
    if (e.event === "response" || e.event === "error") {
        pendingLogWrites.push(persistBkashApiLog(e, ctx));
    }
}