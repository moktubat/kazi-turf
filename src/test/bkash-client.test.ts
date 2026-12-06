// Unit tests for the bKash V2 (non-beta) HTTP client (src/server/payments/bkash.ts).
// Contract tests against the "PGW Tokenized Payment V2 (Non-Beta) API Specification V1.2":
// endpoint paths, headers, request bodies, token grant/refresh/caching, response parsing
// (V2 + legacy beta field names), V2 error mapping and the bKash-host allowlist.
// fetch is stubbed and nothing touches the database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal("fetch", fetchMock);

import { AppError } from "@/server/http";
import { bkashConfigured, bkashCreate, bkashExecute, bkashQuery } from "@/server/payments/bkash";

const CANONICAL = {
    BKASH_BASE_URL: "https://tokenized.sandbox.bka.sh/v2/",
    BKASH_APP_KEY: "test-app-key",
    BKASH_APP_SECRET: "test-app-secret",
    BKASH_USERNAME: "test-merchant-user",
    BKASH_PASSWORD: "test-password",
};

const ALIASES = {
    BKASH_BASE_URL: "https://tokenized.sandbox.bka.sh/v2",
    BKASH_CHECKOUT_URL_APP_KEY: "alias-app-key",
    BKASH_CHECKOUT_URL_APP_SECRET: "alias-app-secret",
    BKASH_CHECKOUT_URL_USER_NAME: "test-merchant-user",
    BKASH_CHECKOUT_URL_PASSWORD: "alias-password",
};

const GRANT_OK = { id_token: "tok-1", refresh_token: "rt-1", expires_in: "3600", token_type: "Bearer" };

const grant = () => fetchMock.mockImplementationOnce(async () => Response.json(GRANT_OK));
const reply = (body: unknown, status = 200) =>
    fetchMock.mockImplementationOnce(async () => Response.json(body, { status }));

const call = (n = 0) => {
    const [input, init] = fetchMock.mock.calls[n] as [string, RequestInit];
    return {
        url: input,
        headers: init.headers as Record<string, string>,
        body: JSON.parse(init.body as string),
    };
};

beforeEach(() => {
    vi.stubEnv("NODE_ENV", "test");
    fetchMock.mockReset();
    delete (globalThis as { __ktBkashToken?: unknown }).__ktBkashToken; // token cache
    for (const k of Object.keys(process.env)) if (k.startsWith("BKASH")) delete process.env[k];
});

afterEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("BKASH")) delete process.env[k];
});

describe("bKash client configuration", () => {
    it("is not configured when credentials are missing", async () => {
        process.env.BKASH_BASE_URL = CANONICAL.BKASH_BASE_URL; // keys missing
        expect(bkashConfigured()).toBe(false);
        await expect(bkashCreate({ amount: 500, invoice: "I", payerReference: "017", callbackURL: "https://x/cb" })).rejects.toMatchObject({
            code: "PAYMENT_UNAVAILABLE",
        } satisfies Partial<AppError>);
    });

    it("accepts the canonical BKASH_* names and strips trailing slashes from the base URL", async () => {
        Object.assign(process.env, CANONICAL);
        expect(bkashConfigured()).toBe(true);
        grant();
        reply({ paymentId: "PID1", bkashURL: "https://sandbox.payment.bkash.com/?paymentId=PID1" });
        await bkashCreate({ amount: 500, invoice: "KTABC1231", payerReference: "01711111111", callbackURL: "https://site.test/api/payments/bkash/callback" });
        expect(call(0).url).toBe("https://tokenized.sandbox.bka.sh/v2/tokenized-checkout/auth/grant-token");
    });

    it("accepts the BKASH_CHECKOUT_URL_* alias names from the bKash credential file", async () => {
        Object.assign(process.env, ALIASES);
        grant();
        reply({ paymentId: "PID1", bkashURL: "https://sandbox.payment.bkash.com/?paymentId=PID1" });
        await bkashCreate({ amount: 500, invoice: "I", payerReference: "017", callbackURL: "https://x/cb" });
        expect(call(0).headers).toMatchObject({ username: "test-merchant-user", password: "alias-password" });
        expect(call(0).body).toEqual({ app_key: "alias-app-key", app_secret: "alias-app-secret" });
    });
});

describe("grant token", () => {
    it("fails with the V2 error fields when the grant is rejected", async () => {
        Object.assign(process.env, CANONICAL);
        reply({ externalCode: "AUTH-X", errorMessageEn: "Unable to authenticate merchant" });
        await expect(bkashExecute("PID1")).rejects.toThrow(/Unable to authenticate merchant.*AUTH-X/);
    });

    it("caches the token across calls (one grant, several API calls)", async () => {
        Object.assign(process.env, CANONICAL);
        grant();
        reply({ paymentId: "PID1", bkashURL: "https://sandbox.payment.bkash.com/?paymentId=PID1" });
        reply({ paymentId: "PID1", transactionStatus: "Completed", trxId: "TRX1", amount: "500.00", currency: "BDT", merchantInvoiceNumber: "I" });
        await bkashCreate({ amount: 500, invoice: "I", payerReference: "017", callbackURL: "https://x/cb" });
        await bkashExecute("PID1");
        expect(fetchMock).toHaveBeenCalledTimes(3); // grant + create + execute, no second grant
    });

    it("refreshes an expired token via the refresh-token API before re-granting", async () => {
        Object.assign(process.env, CANONICAL);
        grant();
        reply({ paymentId: "PID1", bkashURL: "https://sandbox.payment.bkash.com/?paymentId=PID1" });
        await bkashCreate({ amount: 500, invoice: "I", payerReference: "017", callbackURL: "https://x/cb" }); // cache holds rt-1
        fetchMock.mockReset();

        // Time-travel past the token expiry: the cache is stale, so the next call must use
        // the refresh-token API (never a second grant while a refresh_token is held).
        vi.useFakeTimers({ now: Date.now() + 61 * 60 * 1000 });
        try {
            reply({ id_token: "tok-2", refresh_token: "rt-2", expires_in: "3600", token_type: "Bearer" }); // refresh
            reply({ paymentId: "PID1", transactionStatus: "Completed", trxId: "TRX2", amount: "500", currency: "BDT" }); // execute
            expect(await bkashExecute("PID1")).toMatchObject({ state: "COMPLETED", trxId: "TRX2" });
        } finally {
            vi.useRealTimers();
        }
        const urls = fetchMock.mock.calls.map((c) => String(c[0]).slice("https://tokenized.sandbox.bka.sh/v2".length));
        expect(urls).toEqual(["/tokenized-checkout/auth/refresh-token", "/tokenized-checkout/payment/execute"]);
        expect(call(0).body).toEqual({ app_key: "test-app-key", app_secret: "test-app-secret", refresh_token: "rt-1" });
    });
});

describe("create payment", () => {
    beforeEach(() => Object.assign(process.env, CANONICAL));

    it("sends the spec request contract and returns the bkashURL (V2 response)", async () => {
        grant();
        reply({
            paymentId: "TR0011SLImBqE1744870673866",
            bkashURL: "https://sandbox.payment.bkash.com/?paymentId=TR0011SLImBqE1744870673866&hash=x&mode=0011&apiVersion=v2/",
            transactionStatus: "Initiated",
        });
        const r = await bkashCreate({
            amount: 500,
            invoice: "KTABC1231",
            payerReference: "01711111111",
            callbackURL: "https://site.test/api/payments/bkash/callback",
        });

        expect(r).toEqual({ paymentId: "TR0011SLImBqE1744870673866", redirectUrl: "https://sandbox.payment.bkash.com/?paymentId=TR0011SLImBqE1744870673866&hash=x&mode=0011&apiVersion=v2/" });
        const c = call(1);
        expect(c.url).toBe("https://tokenized.sandbox.bka.sh/v2/tokenized-checkout/payment/create");
        expect(c.headers).toMatchObject({ Authorization: "tok-1", "X-App-Key": "test-app-key", Accept: "application/json" });
        expect(c.body).toEqual({
            payerReference: "01711111111",
            callbackURL: "https://site.test/api/payments/bkash/callback",
            amount: "500",
            currency: "BDT",
            intent: "sale",
            merchantInvoiceNumber: "KTABC1231",
        });
    });

    it("still accepts a legacy beta response (paymentID) for a staged rollout", async () => {
        grant();
        reply({ paymentID: "PID-BETA", bkashURL: "https://sandbox.payment.bkash.com/?paymentId=PID-BETA", statusCode: "0000" });
        const r = await bkashCreate({ amount: 500, invoice: "I", payerReference: "017", callbackURL: "https://x/cb" });
        expect(r.paymentId).toBe("PID-BETA");
    });

    it("maps the V2 error body (externalCode / errorMessageEn) to a thrown error", async () => {
        grant();
        reply({ externalCode: "AMT-401", errorMessageEn: "Amount is out of range" });
        await expect(bkashCreate({ amount: 1, invoice: "I", payerReference: "017", callbackURL: "https://x/cb" })).rejects.toThrow(/Amount is out of range.*AMT-401/);
    });

    it("never redirects the customer to a non-bKash host", async () => {
        grant();
        reply({ paymentId: "PID1", bkashURL: "https://evil.example/steal?paymentId=PID1" });
        await expect(bkashCreate({ amount: 500, invoice: "I", payerReference: "017", callbackURL: "https://x/cb" })).rejects.toThrow(/unexpected checkout host/);
    });

    it("retries with a fresh grant when bKash rejects the token (401)", async () => {
        grant();
        reply({ externalCode: "AUTH", errorMessageEn: "expired" }, 401);
        grant();
        reply({ paymentId: "PID1", bkashURL: "https://sandbox.payment.bkash.com/?paymentId=PID1" });
        const r = await bkashCreate({ amount: 500, invoice: "I", payerReference: "017", callbackURL: "https://x/cb" });
        expect(r.paymentId).toBe("PID1");
        expect(fetchMock).toHaveBeenCalledTimes(4); // grant, 401, re-grant, create
    });
});

describe("execute and query payment", () => {
    beforeEach(() => Object.assign(process.env, CANONICAL));

    it("maps a completed execute to COMPLETED with the transaction id", async () => {
        grant();
        reply({
            paymentId: "PID1", trxId: "CDH00MS55A", transactionStatus: "Completed", amount: "500.00",
            currency: "BDT", intent: "sale", merchantInvoiceNumber: "KTABC1231", payerAccount: "01711111111",
        });
        const r = await bkashExecute("PID1");
        expect(call(1).url).toBe("https://tokenized.sandbox.bka.sh/v2/tokenized-checkout/payment/execute");
        expect(call(1).body).toEqual({ paymentId: "PID1" });
        expect(r).toMatchObject({ state: "COMPLETED", paymentId: "PID1", trxId: "CDH00MS55A", amount: 500, currency: "BDT", invoice: "KTABC1231" });
    });

    it("parses an initiated execute as OPEN", async () => {
        grant();
        reply({ paymentId: "PID1", transactionStatus: "Initiated", amount: "500.00", currency: "BDT" });
        expect(await bkashExecute("PID1")).toMatchObject({ state: "OPEN", authorized: false });
    });

    it("maps a failed execute to FAILED", async () => {
        grant();
        reply({ paymentId: "PID1", transactionStatus: "Failed", amount: "500.00", currency: "BDT" });
        expect(await bkashExecute("PID1")).toMatchObject({ state: "FAILED" });
    });

    it("reads the V2 query contract (paymentId body, merchantInvoice response field)", async () => {
        grant();
        reply({
            paymentId: "PID1", verificationStatus: "Complete", trxId: "CDH00MS55A", transactionStatus: "Completed",
            amount: "2.00", currency: "BDT", merchantInvoice: "KTABC1231",
        });
        const r = await bkashQuery("PID1");
        expect(call(1).url).toBe("https://tokenized.sandbox.bka.sh/v2/tokenized-checkout/query/payment");
        expect(call(1).body).toEqual({ paymentId: "PID1" });
        expect(r).toMatchObject({ state: "COMPLETED", trxId: "CDH00MS55A", amount: 2, invoice: "KTABC1231" });
    });

    it("tolerates legacy beta field names (paymentID / trxID)", async () => {
        grant();
        reply({ paymentID: "PID1", trxID: "TRX-BETA", transactionStatus: "Completed", amount: "500", currency: "BDT", merchantInvoiceNumber: "I" });
        expect(await bkashExecute("PID1")).toMatchObject({ state: "COMPLETED", paymentId: "PID1", trxId: "TRX-BETA" });
    });

    it("returns UNKNOWN when transactionStatus is missing entirely", async () => {
        grant();
        reply({ paymentId: "PID1" });
        expect(await bkashQuery("PID1")).toMatchObject({ state: "UNKNOWN" });
    });
});
