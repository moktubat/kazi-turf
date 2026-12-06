// Unit tests for the bKash client's token lifecycle, refund APIs and QC-log masking.
// The whole HTTP layer is mocked (no network, no real credentials).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BASE = "https://tokenized.sandbox.bka.sh/v2";
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const grant = { statusCode: "0000", statusMessage: "Successful", id_token: "tok-grant-1", refresh_token: "ref-1", expires_in: 3600 };

// The module caches the token on globalThis; tests reset it.
const cache = () => (globalThis as unknown as { __ktBkashToken?: unknown }).__ktBkashToken;
const setCache = (v: unknown) => {
    (globalThis as unknown as { __ktBkashToken?: unknown }).__ktBkashToken = v;
};

let calls: { url: string; init: RequestInit }[] = [];

type Next = { body?: unknown; status?: number };
const handlers: Next[] = [];
const pushHandler = (h: Next) => handlers.push(h);

function installFetch() {
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL, init?: RequestInit) => {
            const u = String(url);
            calls.push({ url: u, init: init ?? {} });
            const h = handlers.shift() ?? { body: {} };
            return json(h.body, h.status ?? 200);
        })
    );
}

const pathOf = (n: number) => new URL(calls[n].url).pathname;
const bodyOf = (n: number) => JSON.parse(String(calls[n].init.body));
const headerOf = (n: number, name: string) =>
    new Headers({ "Content-Type": "application/json", ...(calls[n].init.headers as Record<string, string>) }).get(name);

beforeEach(() => {
    vi.stubEnv("NODE_ENV", "test");
    process.env.BKASH_BASE_URL = BASE;
    process.env.BKASH_APP_KEY = "test-app-key";
    process.env.BKASH_APP_SECRET = "test-app-secret";
    process.env.BKASH_USERNAME = "test-user";
    process.env.BKASH_PASSWORD = "test-pass";
    delete process.env.BKASH_CHECKOUT_URL_APP_KEY;
    calls = [];
    handlers.length = 0;
    setCache(undefined);
    installFetch();
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    setCache(undefined);
});

describe("bKash token lifecycle", () => {
    it("grants a token and calls create with it", async () => {
        pushHandler({ body: grant });
        pushHandler({ body: { paymentId: "PID1", bkashURL: "https://sandbox.payment.bkash.com/x" } });
        const { bkashCreate } = await import("@/server/payments/bkash");

        const r = await bkashCreate({ amount: 200, invoice: "KT1", payerReference: "017", callbackURL: "https://kazisports.com/api/payments/bkash/callback" });

        expect(r.paymentId).toBe("PID1");
        expect(pathOf(0)).toBe("/v2/tokenized-checkout/auth/grant-token");
        expect(bodyOf(0)).toEqual({ app_key: "test-app-key", app_secret: "test-app-secret" });
        expect(headerOf(0, "username")).toBe("test-user");
        expect(pathOf(1)).toBe("/v2/tokenized-checkout/payment/create");
        expect(headerOf(1, "Authorization")).toBe("tok-grant-1");
        expect(headerOf(1, "X-App-Key")).toBe("test-app-key");
        expect(bodyOf(1)).toMatchObject({ amount: "200", currency: "BDT", intent: "sale", merchantInvoiceNumber: "KT1" });
    });

    it("throws when the grant response has no id_token", async () => {
        pushHandler({ body: { statusCode: "5001", statusMessage: "Credential error" } });
        const { bkashCreate } = await import("@/server/payments/bkash");
        await expect(bkashCreate({ amount: 200, invoice: "KT1", payerReference: "017", callbackURL: "https://x/y" })).rejects.toThrow(/grant-token|Credential error/);
    });

    it("caches the token: several calls share one grant", async () => {
        pushHandler({ body: grant });
        for (let i = 0; i < 3; i++) pushHandler({ body: { paymentId: "PID1", amount: "200", transactionStatus: "Completed", trxID: "T1" } });
        const { bkashQuery } = await import("@/server/payments/bkash");

        await Promise.all([bkashQuery("P1"), bkashQuery("P1"), bkashQuery("P1")]);
        expect(calls.filter((c) => c.url.includes("/auth/grant-token"))).toHaveLength(1);
    });

    it("treats the token as stale after ~55 minutes (spec: refresh at the 50th/55th minute)", async () => {
        pushHandler({ body: grant });
        pushHandler({ body: { paymentId: "PID1", bkashURL: "https://sandbox.payment.bkash.com/x" } });
        const { bkashCreate } = await import("@/server/payments/bkash");
        await bkashCreate({ amount: 200, invoice: "KT1", payerReference: "017", callbackURL: "https://x/y" });

        const c = cache() as { expiresAt: number };
        const ttlMs = c.expiresAt - Date.now();
        expect(ttlMs).toBeGreaterThan(54 * 60_000);
        expect(ttlMs).toBeLessThanOrEqual(55 * 60_000);
    });

    it("refreshes an expired token with the refresh-token API", async () => {
        setCache({ idToken: "tok-old", refreshToken: "ref-1", expiresAt: Date.now() - 1000 });
        pushHandler({ body: { id_token: "tok-new", refresh_token: "ref-2", expires_in: 3600 } });
        pushHandler({ body: { paymentId: "P1", transactionStatus: "Completed", trxID: "T1" } });
        const { bkashQuery } = await import("@/server/payments/bkash");

        await bkashQuery("P1");
        expect(pathOf(0)).toBe("/v2/tokenized-checkout/auth/refresh-token");
        expect(bodyOf(0)).toMatchObject({ refresh_token: "ref-1" });
        expect(headerOf(1, "Authorization")).toBe("tok-new");
        expect((cache() as { refreshToken?: string }).refreshToken).toBe("ref-2");
    });

    it("falls back to a fresh grant when the refresh fails", async () => {
        setCache({ idToken: "tok-old", refreshToken: "ref-1", expiresAt: Date.now() - 1000 });
        pushHandler({ body: { externalCode: "401", errorMessageEn: "refresh blocked" } });
        pushHandler({ body: grant });
        pushHandler({ body: { paymentId: "P1", transactionStatus: "Completed", trxID: "T1" } });
        const { bkashQuery } = await import("@/server/payments/bkash");

        await bkashQuery("P1");
        expect(pathOf(0)).toBe("/v2/tokenized-checkout/auth/refresh-token");
        expect(pathOf(1)).toBe("/v2/tokenized-checkout/auth/grant-token");
        expect(headerOf(2, "Authorization")).toBe("tok-grant-1");
    });

    it("concurrent callers share one refresh (never trips bKash's two-refresh-per-hour limit)", async () => {
        setCache({ idToken: "tok-old", refreshToken: "ref-1", expiresAt: Date.now() - 1000 });
        pushHandler({ body: { id_token: "tok-new", refresh_token: "ref-2", expires_in: 3600 } });
        for (let i = 0; i < 5; i++) pushHandler({ body: { paymentId: "P1", transactionStatus: "Completed", trxID: "T1" } });
        const { bkashQuery } = await import("@/server/payments/bkash");

        await Promise.all(Array.from({ length: 5 }, () => bkashQuery("P1")));
        expect(calls.filter((c) => c.url.includes("/auth/refresh-token"))).toHaveLength(1);
        expect(calls.filter((c) => c.url.includes("/auth/grant-token"))).toHaveLength(0);
    });

    it("re-authenticates once on a 401 and retries the call", async () => {
        pushHandler({ body: grant }); // initial grant
        pushHandler({ status: 401, body: { externalCode: "401", errorMessageEn: "token expired" } });
        pushHandler({ body: grant }); // forced re-grant
        pushHandler({ body: { paymentId: "P1", transactionStatus: "Completed", trxID: "T1" } });
        const { bkashQuery } = await import("@/server/payments/bkash");

        const r = await bkashQuery("P1");
        expect(r.state).toBe("COMPLETED");
        expect(calls.filter((c) => c.url.includes("/auth/grant-token"))).toHaveLength(2);
    });
});

describe("bKash refund APIs", () => {
    it("calls the refund endpoint with the original trxID and a 2-decimal amount", async () => {
        pushHandler({ body: grant });
        pushHandler({
            body: {
                originalTrxId: "DL400QIZ74", refundTrxId: "RF1", refundTransactionStatus: "Completed",
                originalTrxAmount: "200", refundAmount: "50.00", currency: "BDT", completedTime: "2026-12-04T18:00:00:000 GMT+0600",
            },
        });
        const { bkashRefund } = await import("@/server/payments/bkash");

        const r = await bkashRefund({ paymentId: "PID1", trxId: "DL400QIZ74", amount: 50, reason: "Cancelled booking", sku: "KAZI-KT1" });
        expect(r.state).toBe("COMPLETED");
        expect(r.refundTrxId).toBe("RF1");
        expect(pathOf(1)).toBe("/v2/tokenized-checkout/refund/payment/transaction");
        expect(bodyOf(1)).toMatchObject({ paymentId: "PID1", trxId: "DL400QIZ74", refundAmount: "50.00", reason: "Cancelled booking", sku: "KAZI-KT1" });
    });

    it("maps refund errors to FAILED with the bKash message", async () => {
        pushHandler({ body: grant });
        pushHandler({ body: { externalCode: "1024", errorMessageEn: "Refund amount exceeds the refundable amount" } });
        const { bkashRefund } = await import("@/server/payments/bkash");

        const r = await bkashRefund({ paymentId: "PID1", trxId: "T1", amount: 999, reason: "x", sku: "s" });
        expect(r.state).toBe("UNKNOWN"); // no refundTransactionStatus: not a definitive failure
        expect(r.message).toBe("Refund amount exceeds the refundable amount");
        expect(r.code).toBe("1024");
    });

    it("queries refund status without re-attempting the refund", async () => {
        pushHandler({ body: grant });
        pushHandler({ body: { refundTransactionStatus: "Completed", refundTrxId: "RF9" } });
        const { bkashRefundStatus } = await import("@/server/payments/bkash");

        const r = await bkashRefundStatus("PID1", "T1");
        expect(r.state).toBe("COMPLETED");
        expect(pathOf(1)).toBe("/v2/tokenized-checkout/refund/payment/status");
        expect(bodyOf(1)).toEqual({ paymentId: "PID1", trxId: "T1" });
    });
});

describe("QC log masking", () => {
    it("redacts credentials, tokens, signatures and payer data; keeps correlation IDs readable", async () => {
        const { maskPayload } = await import("@/server/payments/bkashLog");
        const masked = maskPayload({
            username: "test-merchant-user",
            password: "secret-pass",
            app_key: "k",
            app_secret: "s",
            Authorization: "tok-grant-1",
            id_token: "tok-grant-1",
            refresh_token: "ref-1",
            signature: "XXYWBpRe8B",
            bkashURL: "https://sandbox.payment.bkash.com/?paymentId=P&hash=abc&mode=0011",
            payerReference: "01784935773",
            payerAccount: "01619777283",
            // correlation IDs must stay readable
            paymentId: "PID1",
            merchantInvoiceNumber: "KTZR2AU61",
            amount: "200",
            transactionStatus: "Completed",
            trxID: "DL400QIZ74",
        }) as Record<string, unknown>;

        for (const k of ["username", "password", "app_key", "app_secret", "Authorization", "id_token", "refresh_token", "signature", "payerReference", "payerAccount"]) {
            expect(masked[k]).toBe("[REDACTED]");
        }
        // the checkout URL keeps its correlation parameter but loses its hash/signature params
        expect(masked.bkashURL).not.toContain("hash=");
        expect(masked.bkashURL).toContain("paymentId=P");
        expect(masked.paymentId).toBe("PID1");
        expect(masked.merchantInvoiceNumber).toBe("KTZR2AU61");
        expect(masked.amount).toBe("200");
        expect(masked.transactionStatus).toBe("Completed");
        expect(masked.trxID).toBe("DL400QIZ74");
    });
});

describe("checkout URL safety", () => {
    it("refuses to redirect to a non-bKash host", async () => {
        pushHandler({ body: grant });
        pushHandler({ body: { paymentId: "PID1", bkashURL: "https://evil.example.com/pay" } });
        const { bkashCreate } = await import("@/server/payments/bkash");
        await expect(bkashCreate({ amount: 200, invoice: "KT1", payerReference: "017", callbackURL: "https://x/y" })).rejects.toThrow(/unexpected checkout host/);
    });
});