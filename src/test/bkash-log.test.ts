// Tests for the bKash QC audit log (src/server/payments/bkashLog.ts): secret redaction,
// JSONL file writing to logs/bkash-<date>.log, and that a full client round-trip
// (grant + create with stubbed fetch) lands in the log with credentials masked.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal("fetch", fetchMock);

import { bkashCreate } from "@/server/payments/bkash";
import { loggingEnabled, maskPayload } from "@/server/payments/bkashLog";

let dir: string;

const waitForLog = async (): Promise<string> => {
    const file = path.join(dir, `bkash-${new Date().toISOString().slice(0, 10)}.log`);
    for (let i = 0; i < 50; i++) {
        try {
            return await readFile(file, "utf8");
        } catch {
            await new Promise((r) => setTimeout(r, 20)); // writes are fire-and-forget
        }
    }
    throw new Error(`log file never appeared: ${file}`);
};

beforeEach(async () => {
    fetchMock.mockReset();
    dir = await mkdtemp(path.join(tmpdir(), "bkash-log-"));
    vi.stubEnv("BKASH_LOG", "true");
    vi.stubEnv("BKASH_LOG_DIR", dir);
});

afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
});

describe("maskPayload", () => {
    it("redacts sensitive keys wherever they appear in the tree", () => {
        const masked = maskPayload({
            username: "test-merchant-user",
            password: "test-password-<*>",
            app_secret: "test-app-secret-dummy",
            headers: { Authorization: "tok-1", "X-App-Key": "app-key" },
            grant: { id_token: "eyJhbGciOi…", refresh_token: "rt-1", expires_in: "3600" },
            signature: "7O1VKqrts6",
        }) as Record<string, unknown>;
        expect(masked.username).toBe("[REDACTED]"); // the merchant username is personal data (requirement: mask username/password)
        expect(masked.password).toBe("[REDACTED]");
        expect(masked.app_secret).toBe("[REDACTED]");
        expect(masked.headers).toEqual({ Authorization: "[REDACTED]", "X-App-Key": "[REDACTED]" });
        expect(masked.grant).toEqual({ id_token: "[REDACTED]", refresh_token: "[REDACTED]", expires_in: "3600" });
        expect(masked.signature).toBe("[REDACTED]");
    });

    it("redacts customer MSISDN / phone-number fields in any spelling, keeping the rest readable", () => {
        const masked = maskPayload({
            paymentID: "PID1001",
            trxID: "TRX9Z8Y7X6W",
            transactionStatus: "Completed",
            customerMsisdn: "01770000000",
            msisdn: "01770000001",
            payerMsisdn: "01770000002",
            MSISDN: "01770000003",
            customerPhone: "01770000004",
            phone_number: "01770000005",
            mobileNumber: "01770000006",
            customer: { mobile: "01770000007", phone: "01770000008" },
        }) as Record<string, unknown>;
        const dump = JSON.stringify(masked);
        for (let i = 0; i <= 8; i++) expect(dump).not.toContain(`0177000000${i}`);
        expect(masked.customerMsisdn).toBe("[REDACTED]");
        expect(masked.msisdn).toBe("[REDACTED]");
        expect(masked.MSISDN).toBe("[REDACTED]");
        expect(masked.customer).toEqual({ mobile: "[REDACTED]", phone: "[REDACTED]" });
        // Non-personal transaction fields stay intact for the bKash QC review.
        expect(masked).toMatchObject({ paymentID: "PID1001", trxID: "TRX9Z8Y7X6W", transactionStatus: "Completed" });
    });

    it("truncates oversized string values instead of dropping them", () => {
        const long = "x".repeat(600);
        const masked = maskPayload({ note: long }) as { note: string };
        expect(masked.note.length).toBeLessThan(200);
        expect(masked.note).toContain("truncated 600 chars");
    });
});

describe("loggingEnabled", () => {
    it("is off by default in tests unless BKASH_LOG=true", () => {
        vi.stubEnv("BKASH_LOG", "");
        expect(loggingEnabled("https://tokenized.sandbox.bka.sh/v2/")).toBe(false);
        vi.stubEnv("BKASH_LOG", "true");
        expect(loggingEnabled(undefined)).toBe(true);
    });

    it("defaults on for the sandbox base URL outside tests", () => {
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("BKASH_LOG", "");
        try {
            expect(loggingEnabled("https://tokenized.sandbox.bka.sh/v2/")).toBe(true);
            expect(loggingEnabled("https://tokenized.pay.bka.sh/v2/")).toBe(false); // live traffic is not logged
        } finally {
            vi.stubEnv("NODE_ENV", "test");
        }
    });
});

describe("QC log capture", () => {
    it("logs the full grant + create round-trip with secrets redacted", async () => {
        Object.assign(process.env, {
            BKASH_BASE_URL: "https://tokenized.sandbox.bka.sh/v2/",
            BKASH_APP_KEY: "test-app-key",
            BKASH_APP_SECRET: "test-app-secret",
            BKASH_USERNAME: "test-merchant-user",
            BKASH_PASSWORD: "test-password",
        });
        fetchMock
            .mockImplementationOnce(async () => Response.json({ id_token: "tok-1", refresh_token: "rt-1", expires_in: "3600" }))
            .mockImplementationOnce(async () => Response.json({ paymentId: "PID1", bkashURL: "https://sandbox.payment.bkash.com/?paymentId=PID1" }));

        await bkashCreate({ amount: 500, invoice: "KTABC1231", payerReference: "01711111111", callbackURL: "https://site.test/api/payments/bkash/callback" });

        const text = await waitForLog();
        const events = text.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

        const grantReq = events.find((e) => e.event === "request" && String(e.api).endsWith("/auth/grant-token")) as Record<string, unknown>;
        expect(grantReq.body).toEqual({ app_key: "[REDACTED]", app_secret: "[REDACTED]" });
        expect(grantReq.headers).toMatchObject({ username: "[REDACTED]", password: "[REDACTED]" });

        const createRes = events.find((e) => e.event === "response" && String(e.api).endsWith("/payment/create")) as Record<string, unknown>;
        expect((createRes.body as Record<string, unknown>).paymentId).toBe("PID1");
        expect(typeof createRes.durationMs).toBe("number");

        // The actual secrets must appear nowhere in the file.
        expect(text).not.toContain("test-password");
        expect(text).not.toContain("test-app-secret");
        expect(text).not.toContain("tok-1");
    });
});