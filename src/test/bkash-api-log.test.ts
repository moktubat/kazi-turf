// bkash_api_logs persistence tests: the REAL bKash client runs against a mocked global fetch
// (no network), so we assert what the backend actually persists for grant token / create /
// execute — success, failure, redaction, correlation and fail-safety. Settlement behavior is
// covered by payments.test.ts (incl. the PAID-on-full-advance regression) and the token
// lifecycle by bkash-token.test.ts; both are run alongside this file.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { BkashApiLogModel } from "@/models";
import { bkashCreate, bkashExecute } from "@/server/payments/bkash";
import { awaitBkashApiLogWrites } from "@/server/payments/bkashLog";
import { formatBkashLogTxt } from "@/server/payments/bkashLogExport";
import type { BkashApiLog } from "@/server/payments/bkashLogTypes";
import { resetDb, startDb, stopDb } from "./helpers";

const APP_KEY = "test-app-key";
const APP_SECRET = "test-app-secret-9f3a";
const ID_TOKEN = "RAW.IDTOKEN.VALUE";
const REFRESH_TOKEN = "RAW.REFRESHTOKEN.VALUE";

const grantBody = {
    id_token: ID_TOKEN,
    refresh_token: REFRESH_TOKEN,
    expires_in: 3600,
    statusCode: "0000",
    statusMessage: "Success",
};
const createBody = {
    paymentID: "PID1001",
    amount: "200.00",
    currency: "BDT",
    intent: "sale",
    merchantInvoiceNumber: "KTTEST01",
    transactionStatus: "Initiated",
    paymentCreateTime: "2026-12-06T10:00:00:000 GMT+0600",
    bkashURL: "https://sandbox.payment.bkash.com/?paymentID=PID1001&hash=abc123",
    statusCode: "0000",
    statusMessage: "Success",
};
const executeBody = {
    paymentID: "PID1001",
    trxID: "TRX9Z8Y7X6W",
    amount: "200.00",
    currency: "BDT",
    intent: "sale",
    merchantInvoiceNumber: "KTTEST01",
    transactionStatus: "Completed",
    transactionCreateTime: "2026-12-06T10:02:00:000 GMT+0600",
    statusCode: "0000",
    statusMessage: "Successful",
};

// One fetch mock that answers by API path; per-test overrides below.
const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input);
    const path = new URL(url).pathname;
    const body = path.includes("grant-token")
        ? grantBody
        : path.includes("payment/create")
            ? createBody
            : executeBody;
    return new Response(JSON.stringify(body), { status: 200 });
});

const getLogs = async (where: Record<string, unknown> = {}): Promise<BkashApiLog[]> =>
    (await BkashApiLogModel.find(where).sort({ ts: 1 }).lean()) as unknown as BkashApiLog[];

// The real gateway serves /v2/tokenized-checkout/* — match by API family, not the exact path.
const GRANT = { operation: /grant-token/ };
const CREATE = { operation: /payment\/create/ };
const EXECUTE = { operation: /payment\/execute/ };

beforeAll(startDb, 180_000);
afterAll(stopDb);
beforeEach(async () => {
    await resetDb();
    await BkashApiLogModel.deleteMany({});
    awaitBkashApiLogWrites(); // drop writes left over from the previous test
    // A cold token cache makes every test deterministic: grant → create → execute.
    const g = globalThis as unknown as { __ktBkashToken?: unknown; __ktBkashTokenInflight?: unknown };
    delete g.__ktBkashToken;
    delete g.__ktBkashTokenInflight;
    process.env.BKASH_LOG = "true"; // the test gate for loggingEnabled()
    process.env.BKASH_LOG_DIR = "/tmp/bkash-log-test";
    process.env.BKASH_BASE_URL = "https://tokenized.sandbox.bka.sh/v2/";
    process.env.BKASH_APP_KEY = APP_KEY;
    process.env.BKASH_APP_SECRET = APP_SECRET;
    process.env.BKASH_USERNAME = "sandboxTokenizedUser";
    process.env.BKASH_PASSWORD = "sandboxTokenizedPass";
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(fetchMock).mockClear().mockImplementation(async (input: unknown) => {
        const url = String(input instanceof Request ? input.url : input);
        const path = new URL(url).pathname;
        const body = path.includes("grant-token") ? grantBody : path.includes("payment/create") ? createBody : executeBody;
        return new Response(JSON.stringify(body), { status: 200 });
    });
});

/** One full sandbox-shaped transaction with a fresh token: grant → create → execute. */
async function runTransaction(correlationId = "corr-TX1") {
    const created = await bkashCreate(
        { amount: 200, invoice: "KTTEST01", payerReference: "01711111111", callbackURL: "http://localhost:3000/api/payments/bkash/callback" },
        { correlationId, bookingRef: "KT-TEST01" }
    );
    const executed = await bkashExecute(created.paymentId, { correlationId, bookingRef: "KT-TEST01", invoice: "KTTEST01" });
    await awaitBkashApiLogWrites();
    return { created, executed };
}

describe("bkash_api_logs persistence", () => {
    it("captures the Grant Token API response", async () => {
        await runTransaction();
        const grants = await getLogs(GRANT);
        expect(grants).toHaveLength(1);
        const g = grants[0];
        expect(g.provider).toBe("BKASH");
        expect(g.event).toBe("response");
        expect(g.ok).toBe(true);
        expect(g.httpStatus).toBe(200);
        const body = g.body as Record<string, unknown>;
        expect(body.expires_in).toBe(3600); // token lifetime, never the token itself
        expect(body.statusCode).toBe("0000");
        expect(body.statusMessage).toBe("Success");
        expect(g.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it("captures the Create Payment API response", async () => {
        await runTransaction();
        const creates = await getLogs(CREATE);
        expect(creates).toHaveLength(1);
        const c = creates[0];
        expect(c.ok).toBe(true);
        expect(c.httpStatus).toBe(200);
        expect(c.paymentId).toBe("PID1001");
        expect(c.invoice).toBe("KTTEST01");
        const body = c.body as Record<string, unknown>;
        expect(body.paymentID).toBe("PID1001");
        expect(body.amount).toBe("200.00");
        expect(body.currency).toBe("BDT");
        expect(body.intent).toBe("sale");
        expect(body.merchantInvoiceNumber).toBe("KTTEST01");
        expect(body.transactionStatus).toBe("Initiated");
    });

    it("captures the Execute Payment API response", async () => {
        await runTransaction();
        const execs = await getLogs(EXECUTE);
        expect(execs).toHaveLength(1);
        const e = execs[0];
        expect(e.ok).toBe(true);
        expect(e.paymentId).toBe("PID1001");
        expect(e.invoice).toBe("KTTEST01");
        const body = e.body as Record<string, unknown>;
        expect(body.trxID).toBe("TRX9Z8Y7X6W");
        expect(body.transactionStatus).toBe("Completed");
        expect(body.amount).toBe("200.00");
        expect(body.currency).toBe("BDT");
        expect(body.intent).toBe("sale");
        expect(body.merchantInvoiceNumber).toBe("KTTEST01");
    });

    it("persists the record fields exactly once per call, tied to the booking", async () => {
        await runTransaction();
        const all = await getLogs();
        expect(all).toHaveLength(3); // grant + create + execute, nothing else
        for (const r of all) {
            expect(r.correlationId).toBe("corr-TX1");
            expect(r.bookingRef).toBe("KT-TEST01");
            expect(typeof r.ts).toBe("string");
        }
        const exec = all.find((r) => r.operation.includes("execute"));
        expect(exec?.invoice).toBe("KTTEST01");
    });

    it("logs failed API responses (HTTP 500 and transport errors)", async () => {
        // HTTP failure: execute returns 500.
        vi.mocked(fetchMock).mockImplementation(async (input: unknown) => {
            const url = String(input instanceof Request ? input.url : input);
            if (new URL(url).pathname.includes("payment/execute")) {
                return new Response(JSON.stringify({ statusCode: "5013", statusMessage: "Internal Server Error" }), { status: 500 });
            }
            const path = new URL(url).pathname;
            const body = path.includes("grant-token") ? grantBody : createBody;
            return new Response(JSON.stringify(body), { status: 200 });
        });
        // runTransaction's execute now hits the 500: the response is logged as a failure
        // (parse keeps the state UNKNOWN; nothing throws).
        await runTransaction("corr-FAIL");
        await awaitBkashApiLogWrites();

        const execs = await getLogs({ ...EXECUTE, correlationId: "corr-FAIL" });
        expect(execs).toHaveLength(1);
        expect(execs[0].ok).toBe(false);
        expect(execs[0].httpStatus).toBe(500);
        expect((execs[0].body as Record<string, unknown>).statusCode).toBe("5013");

        // Transport failure: fetch rejects (bKash unreachable).
        vi.mocked(fetchMock).mockRejectedValue(new Error("connect ETIMEDOUT"));
        await bkashExecute("PID-OFFLINE", { correlationId: "corr-NET", bookingRef: "KT-TEST02", invoice: "KTTEST02" }).catch(() => {});
        await awaitBkashApiLogWrites();
        const net = await getLogs({ correlationId: "corr-NET" });
        expect(net).toHaveLength(1);
        expect(net[0].event).toBe("error");
        expect(net[0].ok).toBe(false);
        expect(net[0].httpStatus).toBeUndefined();
        expect(net[0].message).toContain("ETIMEDOUT");
    });

    it("never persists id_token, refresh_token or credential values", async () => {
        await runTransaction();
        const all = await getLogs();
        const dump = JSON.stringify(all);
        expect(dump).not.toContain(ID_TOKEN);
        expect(dump).not.toContain(REFRESH_TOKEN);
        expect(dump).not.toContain(APP_SECRET);
        expect(dump).not.toContain(APP_KEY);
        expect(dump).not.toContain("sandboxTokenizedUser");
        expect(dump).not.toContain("sandboxTokenizedPass");
        const grant = all.find((r) => r.operation.includes("grant-token"))!;
        const body = grant.body as Record<string, unknown>;
        expect(body.id_token).toBe("[REDACTED]");
        expect(body.refresh_token).toBe("[REDACTED]");
    });

    it("a failing log write never breaks the payment flow", async () => {
        const spy = vi.spyOn(BkashApiLogModel, "create").mockRejectedValue(new Error("db write failed"));
        const created = await bkashCreate(
            { amount: 200, invoice: "KTTEST02", payerReference: "01711111111", callbackURL: "http://localhost:3000/api/payments/bkash/callback" },
            { correlationId: "corr-RESILIENT", bookingRef: "KT-TEST03" }
        );
        expect(created.paymentId).toBe("PID1001"); // the payment flow was not interrupted
        expect(created.redirectUrl).toContain("sandbox.payment.bkash.com");
        await awaitBkashApiLogWrites(); // settled, swallowed, warned — never thrown
        spy.mockRestore();
    });

    it("the three API calls of one transaction share the correlation ID", async () => {
        await runTransaction("corr-LINKED");
        const linked = await getLogs({ correlationId: "corr-LINKED" });
        const ops = linked.map((r) => r.operation);
        expect(ops).toHaveLength(3);
        expect(ops[0]).toContain("grant-token");
        expect(ops[1]).toContain("payment/create");
        expect(ops[2]).toContain("payment/execute");
        expect(new Set(linked.map((r) => r.correlationId))).toEqual(new Set(["corr-LINKED"]));
    });
});

describe("bkash-sandbox-transaction-log.txt export", () => {
    it("renders the three sanitized API response sections", async () => {
        await runTransaction("corr-EXPORT");
        const records = await getLogs({ correlationId: "corr-EXPORT" });
        const txt = formatBkashLogTxt(records, "correlationId=corr-EXPORT");
        expect(txt).toContain("1. GRANT TOKEN API RESPONSE");
        expect(txt).toContain("2. CREATE PAYMENT API RESPONSE");
        expect(txt).toContain("3. EXECUTE PAYMENT API RESPONSE");
        expect(txt).toContain("HTTP status    : 200");
        expect(txt).toContain('"transactionStatus": "Completed"');
        expect(txt).toContain("[REDACTED]");
        expect(txt).not.toContain(ID_TOKEN);
        expect(txt).not.toContain(APP_SECRET);
    });
});