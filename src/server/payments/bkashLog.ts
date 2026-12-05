// QC audit log for bKash API traffic: appends one JSON line per event to
//   <project>/logs/bkash-<YYYY-MM-DD>.log
// The bKash team's QC step asks for the grant / create / execute (and query) request and
// response payloads of a successful sandbox transaction — share that day's file with them.
//
// Safety rules:
// - Secrets are REDACTED before writing (passwords, app secret, tokens, signatures) — the
//   log is safe to email. Payment IDs, trxIDs, amounts and statuses stay readable.
// - Logging never throws and never blocks the payment: failures fall back to console.warn.
// - On by default against the sandbox (what QC needs); OFF against the live gateway and in
//   tests unless BKASH_LOG=true. Set BKASH_LOG=false to force off, BKASH_LOG_DIR to relocate.
import "server-only";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

// "payer" covers payerAccount / payerReference (the customer's wallet number and the phone
// we sent as payerReference — both personal data bKash QC must NOT receive in clear).
// "username" is the merchant portal username (a phone number).
const SENSITIVE_KEY = /passwo?rd|secret|token|authorization|signature|hash|pin|credential|app[-_]?key|payer|wallet|username/i;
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
    // Default: sandbox only (QC phase). Live traffic is not logged to disk.
    return !!baseUrl?.includes("sandbox");
}

function logDir(): string {
    return process.env.BKASH_LOG_DIR?.trim() || path.join(process.cwd(), "logs");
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

/** Fire-and-forget JSON-line append. Never throws; errors are visible in the server console. */
export function logBkash(e: BkashLogEvent, baseUrl?: string): void {
    if (!loggingEnabled(baseUrl)) return;
    const line = JSON.stringify({
        ts: new Date().toISOString(),
        ...e,
        headers: e.headers ? (maskPayload(e.headers) as Record<string, string>) : undefined,
        body: e.body === undefined ? undefined : maskPayload(e.body),
    });
    const dir = logDir();
    const file = path.join(dir, `bkash-${new Date().toISOString().slice(0, 10)}.log`);
    void (async () => {
        try {
            await mkdir(dir, { recursive: true });
            await appendFile(file, line + "\n", "utf8");
        } catch (err) {
            console.warn(`[bkash] could not write QC log (${file}):`, err instanceof Error ? err.message : err);
        }
    })();
}