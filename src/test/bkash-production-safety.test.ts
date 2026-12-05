// Production-readiness guards for the bKash integration, all offline (no network, no
// credentials used): the base-URL host check (credentials must never be sent to a
// non-bKash host), name-only configuration problem reporting, and the public-HTTPS
// callback guard that production relies on (bKash redirects the customer's browser to
// AUTH_URL, so a dev origin must never reach a live checkout).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertBkashApiBase, bkashConfigProblem, bkashConfigured, bkashCreate, isBkashApiHost } from "@/server/payments/bkash";
import { assertPublicCallbackBase } from "@/server/payments/start";

const SANDBOX = "https://tokenized.sandbox.bka.sh/v2/";
const LIVE = "https://tokenized.pay.bka.sh/v2/";

function setBkashEnv(baseUrl: string | undefined) {
    if (baseUrl === undefined) delete process.env.BKASH_BASE_URL;
    else process.env.BKASH_BASE_URL = baseUrl;
    process.env.BKASH_APP_KEY = "test-app-key";
    process.env.BKASH_APP_SECRET = "test-app-secret";
    process.env.BKASH_USERNAME = "test-user";
    process.env.BKASH_PASSWORD = "test-pass";
    delete process.env.BKASH_CHECKOUT_URL_APP_KEY;
    delete process.env.BKASH_CHECKOUT_URL_APP_SECRET;
    delete process.env.BKASH_CHECKOUT_URL_USER_NAME;
    delete process.env.BKASH_CHECKOUT_URL_PASSWORD;
}

beforeEach(() => {
    vi.stubEnv("NODE_ENV", "test");
    setBkashEnv(SANDBOX);
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe("BKASH_BASE_URL host guard (credentials never leave for a stranger)", () => {
    it("accepts the sandbox and live v2 gateways, with or without a trailing slash", () => {
        expect(assertBkashApiBase(SANDBOX)).toBe("https://tokenized.sandbox.bka.sh/v2");
        expect(assertBkashApiBase(LIVE)).toBe("https://tokenized.pay.bka.sh/v2");
        expect(assertBkashApiBase("https://tokenized.sandbox.bka.sh/v2")).toBe("https://tokenized.sandbox.bka.sh/v2");
    });

    it("isBkashApiHost: exactly the bKash-owned hosts", () => {
        expect(isBkashApiHost("tokenized.sandbox.bka.sh")).toBe(true);
        expect(isBkashApiHost("tokenized.pay.bka.sh")).toBe(true);
        expect(isBkashApiHost("payment.bkash.com")).toBe(true);
        expect(isBkashApiHost("evil.example")).toBe(false);
        expect(isBkashApiHost("bka.sh.evil.example")).toBe(false); // suffix trick
        expect(isBkashApiHost("notbkash.com")).toBe(false);
    });

    it("refuses http, non-bKash hosts and garbage BEFORE any credential is sent", () => {
        expect(() => assertBkashApiBase("http://tokenized.sandbox.bka.sh/v2")).toThrow(/https/);
        expect(() => assertBkashApiBase("https://evil.example/v2")).toThrow(/bKash gateway/);
        expect(() => assertBkashApiBase("https://tokenized.sandbox.bka.sh.evil.example/v2")).toThrow(/bKash gateway/);
        expect(() => assertBkashApiBase("not a url")).toThrow(/valid URL/);
        expect(() => assertBkashApiBase("")).toThrow(/valid URL/);
    });

    it("a misconfigured base fails closed: payments unavailable, credentials never posted", async () => {
        setBkashEnv("https://evil.example/v2");
        expect(bkashConfigured()).toBe(false); // the old code would have "configured" itself and posted the app secret there
        await expect(bkashCreate({ amount: 100, invoice: "INV", payerReference: "017", callbackURL: "https://kazisports.com/api/payments/bkash/callback" }))
            .rejects.toMatchObject({ code: "PAYMENT_UNAVAILABLE", status: 503 });
    });
});

describe("configuration problem reporting (names only, never values)", () => {
    it("reports null when everything is configured and safe", () => {
        expect(bkashConfigProblem()).toBeNull();
        expect(bkashConfigured()).toBe(true);
    });

    it("names the missing variables, including through the BKASH_CHECKOUT_URL_* aliases", () => {
        delete process.env.BKASH_APP_KEY;
        delete process.env.BKASH_PASSWORD;
        const problem = bkashConfigProblem()!;
        expect(problem).toContain("BKASH_APP_KEY");
        expect(problem).toContain("BKASH_CHECKOUT_URL_APP_KEY"); // the alias that could supply it
        expect(problem).toContain("BKASH_CHECKOUT_URL_PASSWORD");
        expect(problem).not.toContain("test-app-key"); // never a value
        expect(problem).not.toContain("test-pass");

        // Aliases alone are enough.
        process.env.BKASH_CHECKOUT_URL_APP_KEY = "alias-key";
        process.env.BKASH_CHECKOUT_URL_PASSWORD = "alias-pass";
        expect(bkashConfigProblem()).toBeNull();
        expect(bkashConfigured()).toBe(true);
    });

    it("reports an unsafe base URL as a configuration problem", () => {
        setBkashEnv("https://evil.example/v2");
        expect(bkashConfigProblem()).toMatch(/bKash gateway/);
    });

    it("a missing base URL is named, and configured() is false", () => {
        setBkashEnv(undefined);
        expect(bkashConfigProblem()).toContain("BKASH_BASE_URL");
        expect(bkashConfigured()).toBe(false);
    });
});

describe("public callback guard (AUTH_URL builds the bKash callback URL)", () => {
    const PROD = "https://kazisports.com";

    it("accepts the public https origin in production", () => {
        expect(assertPublicCallbackBase(PROD, true)).toBe(PROD);
        expect(assertPublicCallbackBase(`${PROD}/`, true)).toBe(PROD);
    });

    it("production refuses localhost, private addresses and plain http", () => {
        expect(() => assertPublicCallbackBase("http://localhost:3000", true)).toThrow(/https/);
        expect(() => assertPublicCallbackBase("https://localhost:3000", true)).toThrow(/public site origin/);
        expect(() => assertPublicCallbackBase("https://127.0.0.1", true)).toThrow(/public site origin/);
        expect(() => assertPublicCallbackBase("https://192.168.1.10", true)).toThrow(/public site origin/);
        expect(() => assertPublicCallbackBase("https://10.0.0.5", true)).toThrow(/public site origin/);
    });

    it("production refuses a missing or unparseable AUTH_URL", () => {
        expect(() => assertPublicCallbackBase(undefined, true)).toThrow(/AUTH_URL is not set/);
        expect(() => assertPublicCallbackBase("", true)).toThrow(/AUTH_URL is not set/);
        expect(() => assertPublicCallbackBase("kazisports.com", true)).toThrow(/valid URL/);
    });

    it("non-production keeps localhost working (sandbox development), with a warning", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        expect(assertPublicCallbackBase("http://localhost:3000", false)).toBe("http://localhost:3000");
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("local address"));
        warn.mockRestore();
    });
});
