// Thin client for the bKash "PGW Tokenized Payment V2 (Non-Beta)" API (spec V1.2), WITHOUT
// agreement (no saved-wallet tokenization): Grant Token -> Create Payment -> customer pays on
// bKash's page -> Execute (after a success callback) / Query Payment (verification + cron).
//
// Why this replaced the older client: the beta endpoints (/tokenized/checkout/*) were replaced
// by /tokenized-checkout/* on base https://tokenized.sandbox.bka.sh/v2/ (or the live v2 base),
// and the response contract changed: errors come back as { externalCode, errorMessageEn }
// instead of { statusCode, statusMessage }, create returns `paymentId` (lowercase "d") and
// query returns `merchantInvoice` (not merchantInvoiceNumber). Parsing still tolerates the
// legacy beta field names so a staged rollout on the old gateway keeps working.
//
// Credentials stay server-side and are never logged. Env names follow the merchant portal's
// Checkout URL credentials; the BKASH_CHECKOUT_URL_* spellings from the bKash team's
// credential file are accepted as aliases.
import "server-only";
import { randomUUID } from "node:crypto";
import { AppError } from "@/server/http";

interface Config {
    baseUrl: string;
    appKey: string;
    appSecret: string;
    username: string;
    password: string;
}

export interface RemotePayment {
    state: "COMPLETED" | "OPEN" | "FAILED" | "UNKNOWN";
    authorized?: boolean;
    paymentId?: string;
    trxId?: string;
    amount?: number;
    currency?: string;
    invoice?: string;
    code?: string;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

const pick = (...names: string[]) =>
    names.map((n) => process.env[n]?.trim()).find((v) => v) ?? undefined;

/** True for the ONLY hosts we may ever send credentials to: bKash's sandbox and live gateways. */
export function isBkashApiHost(hostname: string): boolean {
    const h = hostname.toLowerCase();
    return h === "bka.sh" || h === "bkash.com" || h.endsWith(".bka.sh") || h.endsWith(".bkash.com");
}

/**
 * Guards the base URL BEFORE any credential leaves the server: https only, bKash-owned host.
 * A typo in BKASH_BASE_URL must fail closed here, not leak the app secret to a random host.
 */
export function assertBkashApiBase(raw: string): string {
    let u: URL;
    try {
        u = new URL(raw);
    } catch {
        throw new Error("BKASH_BASE_URL is not a valid URL (see .env.example / docs/bkash-integration.md)");
    }
    if (u.protocol !== "https:" || !isBkashApiHost(u.hostname)) {
        throw new Error("BKASH_BASE_URL must be an https bKash gateway, e.g. https://tokenized.sandbox.bka.sh/v2/ (sandbox) or https://tokenized.pay.bka.sh/v2/ (live)");
    }
    return raw.replace(/\/+$/, "");
}

/** The configured credentials, or null when anything is missing/invalid. Never throws. */
function config(): Config | null {
    // Canonical names first, then the BKASH_CHECKOUT_URL_* aliases from the bKash credential file.
    const baseUrl = pick("BKASH_BASE_URL");
    const appKey = pick("BKASH_APP_KEY", "BKASH_CHECKOUT_URL_APP_KEY");
    const appSecret = pick("BKASH_APP_SECRET", "BKASH_CHECKOUT_URL_APP_SECRET");
    const username = pick("BKASH_USERNAME", "BKASH_CHECKOUT_URL_USER_NAME", "BKASH_CHECKOUT_URL_USERNAME");
    const password = pick("BKASH_PASSWORD", "BKASH_CHECKOUT_URL_PASSWORD");
    if (!baseUrl || !appKey || !appSecret || !username || !password) return null;
    // An invalid base fails closed (credentials must never be sent anywhere else).
    try {
        const base = assertBkashApiBase(baseUrl);
        // Non-beta spec paths (/tokenized-checkout/*) hang off the v2 base; the beta base
        // (v1.2.0-beta) served the retired /tokenized/checkout/* paths.
        if (!/\/v2\/?$/.test(base.split("?")[0]) && process.env.NODE_ENV !== "test") {
            console.warn("[bkash] BKASH_BASE_URL does not end in /v2 — the non-beta tokenized-checkout APIs expect the v2 base URL (see docs/bkash-integration.md)");
        }
        return { baseUrl: base, appKey, appSecret, username, password };
    } catch (e) {
        console.error("[bkash]", e instanceof Error ? e.message : "invalid BKASH_BASE_URL");
        return null;
    }
}

export const bkashConfigured = () => config() !== null;

/**
 * WHY payments are unavailable, by variable NAME only (never values) — for the server log.
 * null when everything is configured and safe. Keeps the customer message generic while
 * making the operator's mistake obvious.
 */
export function bkashConfigProblem(): string | null {
    const baseUrl = pick("BKASH_BASE_URL");
    const appKey = pick("BKASH_APP_KEY", "BKASH_CHECKOUT_URL_APP_KEY");
    const appSecret = pick("BKASH_APP_SECRET", "BKASH_CHECKOUT_URL_APP_SECRET");
    const username = pick("BKASH_USERNAME", "BKASH_CHECKOUT_URL_USER_NAME", "BKASH_CHECKOUT_URL_USERNAME");
    const password = pick("BKASH_PASSWORD", "BKASH_CHECKOUT_URL_PASSWORD");
    const missing = [
        !baseUrl && "BKASH_BASE_URL",
        !appKey && "app key (BKASH_APP_KEY or BKASH_CHECKOUT_URL_APP_KEY)",
        !appSecret && "app secret (BKASH_APP_SECRET or BKASH_CHECKOUT_URL_APP_SECRET)",
        !username && "username (BKASH_USERNAME or BKASH_CHECKOUT_URL_USER_NAME)",
        !password && "password (BKASH_PASSWORD or BKASH_CHECKOUT_URL_PASSWORD)",
    ].filter(Boolean);
    if (missing.length > 0) return `missing: ${missing.join(", ")}`;
    if (!baseUrl) return "missing: BKASH_BASE_URL"; // unreachable after the missing check; keeps types honest
    try {
        assertBkashApiBase(baseUrl);
    } catch (e) {
        return e instanceof Error ? e.message : "invalid BKASH_BASE_URL";
    }
    return null;
}

function need(): Config {
    const c = config();
    if (!c) {
        // Name-only, server-side: the customer still sees the generic message below.
        console.error(`[bkash] online payment is not configured correctly (${bkashConfigProblem()})`);
        throw new AppError("PAYMENT_UNAVAILABLE", "Online payment is not available yet.", 503);
    }
    return c;
}

// Per spec: "Implement a default timeout of 30 seconds for all bKash API calls."
const TIMEOUT_MS = 30_000;

// The spec's token lifecycle says to call the Refresh Token API "at the 50th/55th minute"
// of a 60-minute token — and NOT more than twice per hour (exceeding it blocks the IP for
// an hour). So we treat a token as stale after ttl - 5 minutes (≈55) and never fire two
// refreshes/grants for the same expiry (see token()).
const REFRESH_MARGIN_SEC = 300;

const g = globalThis as unknown as {
    // tokenRef: a random issuance reference (NOT derived from the token) for the QC log only —
    // it links each create/execute log to the grant/refresh response that issued its token.
    __ktBkashToken?: { idToken: string; refreshToken?: string; expiresAt: number; tokenRef?: string };
    __ktBkashTokenInflight?: Promise<string>;
};

// Logs every request/response pair to logs/bkash-<date>.log for the bKash QC handover
// (secrets are redacted before writing — see bkashLog.ts). API RESPONSES (and transport
// errors) are additionally persisted to the bkash_api_logs MongoDB collection, tagged with
// the caller's correlation context, so the Super Admin can export one sandbox transaction's
// grant → create → execute responses for the bKash team.
import { logBkash, type BkashCallCtx } from "./bkashLog";

async function post(url: string, body: unknown, headers: Record<string, string>, baseUrl?: string, ctx?: BkashCallCtx) {
    const api = new URL(url).pathname;
    const startedAt = Date.now();
    logBkash({ event: "request", api, headers, body }, baseUrl, ctx);
    try {
        const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
            body: JSON.stringify(body),
            cache: "no-store",
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        logBkash({ event: "response", api, httpStatus: res.status, durationMs: Date.now() - startedAt, body: json }, baseUrl, ctx);
        return { status: res.status, json };
    } catch (e) {
        logBkash({ event: "error", api, durationMs: Date.now() - startedAt, message: e instanceof Error ? e.message : String(e) }, baseUrl, ctx);
        throw e;
    }
}

/** Error text for logs/user messages: V2 errors carry { externalCode, errorMessageEn }. */
function apiError(json: Record<string, unknown>, fallback: string): string {
    const msg = str(json.errorMessageEn) ?? str(json.statusMessage) ?? fallback;
    const code = str(json.externalCode) ?? str(json.statusCode);
    return code ? `${msg} (${code})` : msg;
}

async function grantToken(c: Config, ctx?: BkashCallCtx): Promise<{ idToken: string; refreshToken?: string; ttlSec: number }> {
    const { json } = await post(
        `${c.baseUrl}/tokenized-checkout/auth/grant-token`,
        { app_key: c.appKey, app_secret: c.appSecret },
        { username: c.username, password: c.password },
        c.baseUrl,
        ctx
    );
    const idToken = str(json.id_token);
    if (!idToken) throw new Error(`bKash grant-token failed: ${apiError(json, "no id_token in response")}`);
    return { idToken, refreshToken: str(json.refresh_token), ttlSec: Number(json.expires_in ?? 3600) };
}

// When the cached token should be considered stale: ~55 minutes after issuance for a
// 60-minute token (spec-recommended refresh window), never below a 60-second floor.
const cacheExpiry = (ttlSec: number) => Date.now() + Math.max(60, ttlSec - REFRESH_MARGIN_SEC) * 1000;

async function refreshToken(c: Config, refreshToken: string, ctx?: BkashCallCtx): Promise<string | null> {
    // Log-only: the refreshed token gets its own issuance ref, chained to the one it replaces.
    const tokenRef = randomUUID();
    const parentTokenRef = g.__ktBkashToken?.tokenRef;
    try {
        const { json } = await post(
            `${c.baseUrl}/tokenized-checkout/auth/refresh-token`,
            { app_key: c.appKey, app_secret: c.appSecret, refresh_token: refreshToken },
            { username: c.username, password: c.password },
            c.baseUrl,
            { ...ctx, tokenRef, parentTokenRef }
        );
        const idToken = str(json.id_token);
        if (!idToken) return null;
        const ttl = Number(json.expires_in ?? 3600);
        g.__ktBkashToken = {
            idToken,
            refreshToken: str(json.refresh_token) ?? refreshToken,
            expiresAt: cacheExpiry(ttl),
            tokenRef,
        };
        return idToken;
    } catch {
        return null; // fall through to a fresh grant
    }
}

// One grant/refresh at a time across concurrent requests: every caller awaiting a token
// joins the same in-flight promise, so bKash's refresh rate limit (max two calls/hour)
// can never be tripped by parallel payments or callbacks. Cleared when it settles.
async function obtain(c: Config, force: boolean, ctx?: BkashCallCtx): Promise<string> {
    const cached = g.__ktBkashToken;
    // Re-check after joining: another caller's refresh may already have landed.
    if (!force && cached && cached.expiresAt > Date.now()) return cached.idToken;
    // Expired (and not a forced re-grant): the spec prefers the Refresh Token API over a new grant.
    if (!force && cached?.refreshToken) {
        const t = await refreshToken(c, cached.refreshToken, ctx);
        if (t) return t;
    }

    const tokenRef = randomUUID(); // log-only issuance reference (see __ktBkashToken)
    const { idToken, refreshToken: rt, ttlSec } = await grantToken(c, { ...ctx, tokenRef });
    g.__ktBkashToken = { idToken, refreshToken: rt, expiresAt: cacheExpiry(ttlSec), tokenRef };
    return idToken;
}

function token(c: Config, force = false, ctx?: BkashCallCtx): Promise<string> {
    const cached = g.__ktBkashToken;
    if (!force && cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.idToken);
    if (!g.__ktBkashTokenInflight) {
        g.__ktBkashTokenInflight = obtain(c, force, ctx).finally(() => {
            g.__ktBkashTokenInflight = undefined;
        });
    }
    return g.__ktBkashTokenInflight;
}

async function authed(c: Config, path: string, body: unknown, ctx?: BkashCallCtx): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 2; attempt++) {
        const t = await token(c, attempt === 1, ctx); // second try forces a fresh grant
        // Tag the log with the issuance ref of the token actually used (cached or fresh).
        const cached = g.__ktBkashToken;
        const tokenRef = cached?.idToken === t ? cached.tokenRef : undefined;
        const r = await post(`${c.baseUrl}${path}`, body, { Authorization: t, "X-App-Key": c.appKey }, c.baseUrl, { ...ctx, tokenRef });
        if (r.status !== 401 && r.status !== 403) return r.json;
    }
    throw new Error("bKash rejected the access token");
}

/** The ONE place that maps bKash responses to our states. transactionStatus: "Completed" = paid. */
function parse(json: Record<string, unknown>): RemotePayment {
    const status = str(json.transactionStatus);
    const trxId = str(json.trxID) ?? str(json.trxId);
    const amount = json.amount === undefined ? undefined : Number(json.amount);
    const base = {
        paymentId: str(json.paymentId) ?? str(json.paymentID),
        trxId,
        amount: amount !== undefined && Number.isFinite(amount) ? amount : undefined,
        currency: str(json.currency),
        // create/execute send merchantInvoiceNumber; query/payment returns merchantInvoice.
        invoice: str(json.merchantInvoiceNumber) ?? str(json.merchantInvoice),
        code: str(json.externalCode) ?? str(json.statusCode),
    };

    if (status === "Completed" && trxId) return { ...base, state: "COMPLETED" };
    if (status === "Initiated" || status === "Authorized") {
        return { ...base, state: "OPEN", authorized: status === "Authorized" };
    }
    if (status && /fail|cancel|expire|declin|reject/i.test(status)) return { ...base, state: "FAILED" };
    return { ...base, state: "UNKNOWN" };
}

// Only ever redirect the customer to a bKash-owned host (sandbox.payment.bkash.com / payment.bkash.com).
function assertBkashUrl(raw: string) {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    const ok = u.protocol === "https:" && (host.endsWith(".bka.sh") || host.endsWith(".bkash.com") || host === "bkash.com");
    if (!ok) throw new Error("bKash returned an unexpected checkout host");
}

/** Create a payment (mode 0011 checkout, intent "sale") and return the hosted bkashURL to redirect to.
 *  `ctx` (optional) tags the grant/create API logs with the payment attempt's correlation id. */
export async function bkashCreate(p: {
    amount: number;
    invoice: string;
    payerReference: string;
    callbackURL: string;
}, ctx?: BkashCallCtx): Promise<{ paymentId: string; redirectUrl: string }> {
    const c = need();
    const json = await authed(c, "/tokenized-checkout/payment/create", {
        payerReference: p.payerReference,
        callbackURL: p.callbackURL,
        amount: String(p.amount),
        currency: "BDT",
        intent: "sale",
        merchantInvoiceNumber: p.invoice,
    }, { ...ctx, invoice: ctx?.invoice ?? p.invoice });

    const paymentId = str(json.paymentId) ?? str(json.paymentID);
    const url = str(json.bkashURL);
    if (!paymentId || !url) {
        throw new Error(`bKash create failed: ${apiError(json, "no bkashURL in response")}`);
    }
    assertBkashUrl(url);
    return { paymentId, redirectUrl: url };
}

export async function bkashExecute(paymentId: string, ctx?: BkashCallCtx): Promise<RemotePayment> {
    const c = need();
    return parse(await authed(c, "/tokenized-checkout/payment/execute", { paymentId }, { ...ctx, paymentId: ctx?.paymentId ?? paymentId }));
}

export async function bkashQuery(paymentId: string, ctx?: BkashCallCtx): Promise<RemotePayment> {
    const c = need();
    return parse(await authed(c, "/tokenized-checkout/query/payment", { paymentId }, { ...ctx, paymentId: ctx?.paymentId ?? paymentId }));
}

/* ---------- Refund APIs (V2 supports up to 10 partial refunds per trxID within 60 days) ----------
   These are NEVER called automatically: only an explicit Super-Admin action reaches them
   (see src/server/admin/refunds.ts). The caller passes the ORIGINAL payment's trxID. */

export interface BkashRefundResult {
    state: "COMPLETED" | "FAILED" | "UNKNOWN";
    refundTrxId?: string;
    originalTrxId?: string;
    refundAmount?: number;
    originalTrxAmount?: number;
    completedTime?: string;
    code?: string;
    message?: string;
}

function parseRefund(json: Record<string, unknown>): BkashRefundResult {
    const status = str(json.refundTransactionStatus);
    const num = (v: unknown) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
    };
    return {
        state: status === "Completed" ? "COMPLETED" : status && /fail|cancel|expire|declin|reject/i.test(status) ? "FAILED" : "UNKNOWN",
        refundTrxId: str(json.refundTrxId),
        originalTrxId: str(json.originalTrxId) ?? str(json.trxID) ?? str(json.trxId),
        refundAmount: num(json.refundAmount),
        originalTrxAmount: num(json.originalTrxAmount),
        completedTime: str(json.completedTime),
        code: str(json.externalCode) ?? str(json.statusCode),
        message: str(json.errorMessageEn) ?? str(json.statusMessage),
    };
}

/** Partial/full refund against an executed payment. `trxId` is the ORIGINAL transaction's trxID.
 *  `ctx` (optional) tags the refund API log (bkash_api_logs) with the ORIGINAL payment's
 *  correlation id, so one export shows grant → create → execute → refund together. The refund
 *  response carries no paymentId, so the bKash paymentID is always set on the ctx here. */
export async function bkashRefund(p: {
    paymentId: string;
    trxId: string;
    amount: number;
    reason: string;
    sku: string;
}, ctx?: BkashCallCtx): Promise<BkashRefundResult> {
    const c = need();
    return parseRefund(
        await authed(c, "/tokenized-checkout/refund/payment/transaction", {
            paymentId: p.paymentId,
            refundAmount: p.amount.toFixed(2),
            trxId: p.trxId,
            reason: p.reason,
            sku: p.sku,
        }, { ...ctx, paymentId: ctx?.paymentId ?? p.paymentId })
    );
}

/** Where a refund stands. Resolves an UNKNOWN outcome (timeout) without re-attempting the refund. */
export async function bkashRefundStatus(paymentId: string, trxId: string, ctx?: BkashCallCtx): Promise<BkashRefundResult> {
    const c = need();
    return parseRefund(
        await authed(c, "/tokenized-checkout/refund/payment/status", { paymentId, trxId }, { ...ctx, paymentId: ctx?.paymentId ?? paymentId })
    );
}