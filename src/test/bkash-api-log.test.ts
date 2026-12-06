// bkash_api_logs persistence tests: the REAL bKash client runs against a mocked global fetch
// (no network), so we assert what the backend actually persists for grant token / create /
// execute — success, failure, redaction, correlation and fail-safety. Settlement behavior is
// covered by payments.test.ts (incl. the PAID-on-full-advance regression) and the token
// lifecycle by bkash-token.test.ts; both are run alongside this file.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { BkashApiLogModel } from "@/models";
import { bkashCreate, bkashExecute, bkashRefund, bkashRefundStatus } from "@/server/payments/bkash";
import { awaitBkashApiLogWrites } from "@/server/payments/bkashLog";
import { formatBkashLogTxt } from "@/server/payments/bkashLogExport";
import { findBkashLogsWithTokenOrigin } from "@/server/payments/bkashLogQuery";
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

describe("Grant Token linkage across the 55-minute token reuse", () => {
    const ctxB = { correlationId: "corr-TX2", bookingRef: "KT-TEST02" };
    /** Second payment on the still-cached token: create + execute only, no grant call. */
    async function runSecondTransaction() {
        const created = await bkashCreate(
            { amount: 200, invoice: "KTTEST02", payerReference: "01722222222", callbackURL: "http://localhost:3000/api/payments/bkash/callback" },
            ctxB
        );
        await bkashExecute(created.paymentId, { ...ctxB, invoice: "KTTEST02" });
        await awaitBkashApiLogWrites();
    }

    it("reuses the cached token (one grant for two payments) and tags every call with its issuance ref", async () => {
        await runTransaction("corr-TX1");
        await runSecondTransaction();
        const grants = await getLogs(GRANT);
        expect(grants).toHaveLength(1); // token reuse unchanged: the second payment did NOT re-grant
        const ref = grants[0].tokenRef;
        expect(ref).toMatch(/^[0-9a-f-]{36}$/);
        const usedIt = await getLogs({ operation: /payment\/(create|execute)/ });
        expect(usedIt).toHaveLength(4);
        for (const r of usedIt) expect(r.tokenRef).toBe(ref);
        expect(await getLogs({ correlationId: "corr-TX2", ...GRANT })).toHaveLength(0);
        // The issuance ref is a random reference, never the token itself.
        expect(ref).not.toContain(ID_TOKEN);
    });

    it("the reused payment's export includes the ORIGINAL grant response, plus its own create and execute", async () => {
        await runTransaction("corr-TX1");
        await runSecondTransaction();
        for (const [field, value] of [["correlationId", "corr-TX2"], ["invoice", "KTTEST02"]] as const) {
            const { records, linkedTokenIssuers } = await findBkashLogsWithTokenOrigin(field, value);
            expect(records.map((r) => r.operation.replace(/^.*tokenized-checkout\//, ""))).toEqual(["payment/create", "payment/execute"]);
            expect(linkedTokenIssuers).toHaveLength(1);
            expect(linkedTokenIssuers[0]).toMatchObject({ correlationId: "corr-TX1", ok: true, httpStatus: 200 });
            expect(linkedTokenIssuers[0].operation).toMatch(/grant-token/);

            const txt = formatBkashLogTxt(records, `${field}=${value}`, "2026-12-06T00:00:00.000Z", linkedTokenIssuers);
            const at = ["1. GRANT TOKEN API RESPONSE", "2. CREATE PAYMENT API RESPONSE", "3. EXECUTE PAYMENT API RESPONSE"].map((t) => txt.indexOf(t));
            expect(at.every((i) => i >= 0)).toBe(true);
            expect([...at].sort((a, b) => a - b)).toEqual(at);
            expect(txt).toContain("ORIGINAL GRANT TOKEN API RESPONSE — called earlier (correlationId corr-TX1)");
            expect(txt).toContain("REUSED cached token (bKash 55-minute reuse)");
            expect(txt).toContain('"statusMessage": "Success"'); // the actual grant response body
            expect(txt).toContain('"expires_in": 3600');
            expect(txt).toContain('"transactionStatus": "Completed"'); // the actual execute body
            expect(txt).not.toContain(ID_TOKEN);
            expect(txt).not.toContain(REFRESH_TOKEN);
            expect(txt).not.toContain(APP_SECRET);
            expect(txt).not.toContain(APP_KEY);
            expect(txt).not.toContain("01722222222"); // payerReference (customer phone)
        }
    });

    it("the transaction that obtained the token shows its grant as obtained during this transaction, with nothing linked", async () => {
        await runTransaction("corr-TX1");
        const { records, linkedTokenIssuers } = await findBkashLogsWithTokenOrigin("correlationId", "corr-TX1");
        expect(records).toHaveLength(3);
        expect(linkedTokenIssuers).toHaveLength(0);
        const txt = formatBkashLogTxt(records, "correlationId=corr-TX1", undefined, linkedTokenIssuers);
        expect(txt).toContain("token obtained during this transaction");
        expect(txt).not.toContain("ORIGINAL GRANT TOKEN");
    });

    it("after a refresh, links the refresh response AND the grant that started the chain", async () => {
        await runTransaction("corr-TX1");
        // Age the cached token past its ~55-minute reuse window: the client refreshes it.
        const g = globalThis as unknown as { __ktBkashToken?: { expiresAt: number } };
        g.__ktBkashToken!.expiresAt = Date.now() - 1;
        vi.mocked(fetchMock).mockImplementation(async (input: unknown) => {
            const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
            const body = path.includes("refresh-token")
                ? { id_token: "RAW.REFRESHED.IDTOKEN", refresh_token: REFRESH_TOKEN, expires_in: 3600, statusCode: "0000", statusMessage: "Success" }
                : path.includes("payment/create") ? createBody : executeBody;
            return new Response(JSON.stringify(body), { status: 200 });
        });
        await runSecondTransaction();

        const { records, linkedTokenIssuers } = await findBkashLogsWithTokenOrigin("invoice", "KTTEST02");
        // The refresh ran under the second payment's context, so it is one of its own records.
        expect(records.map((r) => r.operation.replace(/^.*tokenized-checkout\//, ""))).toEqual(
            ["auth/refresh-token", "payment/create", "payment/execute"]
        );
        expect(linkedTokenIssuers).toHaveLength(1);
        expect(linkedTokenIssuers[0].operation).toMatch(/grant-token/);
        const txt = formatBkashLogTxt(records, "invoice=KTTEST02", undefined, linkedTokenIssuers);
        expect(txt).toContain("1. GRANT TOKEN API RESPONSE");
        expect(txt).not.toContain("RAW.REFRESHED.IDTOKEN");
        expect(txt).not.toContain(ID_TOKEN);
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
// Refund / refund-status API logging. The real client runs against the mocked network.
// Partial refund: ৳100 of ৳200 — the owner-approved 50% tier. NOTE: the official V2 spec PDF is
// not in this repo, so these bodies mirror the fields the existing parser (parseRefund) reads and
// the existing fixture in bkash-token.test.ts — they are NOT verified against the spec; the
// refund-STATUS shape in particular must be confirmed in a real sandbox run.
const refundBody = {
    originalTrxId: "TRX9Z8Y7X6W",
    refundTrxId: "RFTRX0001",
    refundTransactionStatus: "Completed",
    originalTrxAmount: "200",
    refundAmount: "100.00",
    currency: "BDT",
    completedTime: "2026-12-06T11:00:00:000 GMT+0600",
};

/** Answers refund paths with the given body/status; everything else as the default mock does. */
const answerRefunds = (refund: unknown, httpStatus = 200) =>
    vi.mocked(fetchMock).mockImplementation(async (input: unknown) => {
        const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
        if (path.includes("/refund/")) return new Response(JSON.stringify(refund), { status: httpStatus });
        const body = path.includes("grant-token") ? grantBody : path.includes("payment/create") ? createBody : executeBody;
        return new Response(JSON.stringify(body), { status: 200 });
    });

const REFUND = { operation: /refund\/payment\/transaction/ };
const refundCtx = (correlationId: string) => ({ correlationId, bookingRef: "KT-TEST01", invoice: "KTTEST01", paymentId: "PID1001" });

describe("refund API logging", () => {
    it("A: persists refund + refund-status under the original payment's correlation id, exactly once each", async () => {
        answerRefunds(refundBody);
        await runTransaction("corr-REFUND"); // grant → create → execute (token is then cached)
        const r = await bkashRefund(
            { paymentId: "PID1001", trxId: "TRX9Z8Y7X6W", amount: 100, reason: "Cancelled booking", sku: "KAZI-KT-TEST01" },
            refundCtx("corr-REFUND")
        );
        const s = await bkashRefundStatus("PID1001", "TRX9Z8Y7X6W", refundCtx("corr-REFUND"));
        await awaitBkashApiLogWrites();
        expect(r).toMatchObject({ state: "COMPLETED", refundTrxId: "RFTRX0001", refundAmount: 100, originalTrxAmount: 200 });
        expect(s.state).toBe("COMPLETED");

        // Order-insensitive: persistence is fire-and-forget and `ts` is stamped at write time,
        // so write order is not guaranteed. Sorted equality still proves exactly-once-each.
        // (Reading order for the bKash team comes from the TXT section grouping — test D.)
        const linked = await getLogs({ correlationId: "corr-REFUND" });
        const ops = linked.map((l) => l.operation.replace(/^.*tokenized-checkout\//, "")).sort();
        expect(ops).toEqual(
            ["auth/grant-token", "payment/create", "payment/execute", "refund/payment/status", "refund/payment/transaction"].sort()
        );
        const refund = linked.find((l) => /refund\/payment\/transaction/.test(l.operation))!;
        const status = linked.find((l) => /refund\/payment\/status/.test(l.operation))!;
        for (const rec of [refund, status]) {
            expect(rec).toMatchObject({ ok: true, httpStatus: 200, invoice: "KTTEST01", paymentId: "PID1001", bookingRef: "KT-TEST01" });
        }
        expect(refund.body).toMatchObject({ refundTrxId: "RFTRX0001", refundTransactionStatus: "Completed", refundAmount: "100.00" });
        expect(await getLogs({ invoice: "KTTEST01", operation: /refund/ })).toHaveLength(2); // invoice export finds them
        expect(await getLogs({ correlationId: "unattributed" })).toHaveLength(0);
    });

    it("B: without ctx, a refund log stays unattributed but keeps the bKash paymentID", async () => {
        answerRefunds(refundBody);
        await bkashRefund({ paymentId: "PID-NOCTX", trxId: "T1", amount: 200, reason: "x", sku: "s" });
        await awaitBkashApiLogWrites();
        const refunds = await getLogs(REFUND);
        expect(refunds).toHaveLength(1);
        expect(refunds[0].paymentId).toBe("PID-NOCTX"); // the refund response itself carries no paymentId
        expect(refunds[0].correlationId).toBe("unattributed");
    });

    it("C: logs a rejected (non-2xx) refund response as a failure; the result stays UNKNOWN", async () => {
        // Same error fixture as bkash-token.test.ts — not a spec-verified code.
        answerRefunds({ externalCode: "1024", errorMessageEn: "Refund amount exceeds the refundable amount" }, 400);
        const r = await bkashRefund(
            { paymentId: "PID1001", trxId: "TRX9Z8Y7X6W", amount: 999, reason: "x", sku: "s" },
            refundCtx("corr-REFUND-FAIL")
        );
        await awaitBkashApiLogWrites();
        expect(r.state).toBe("UNKNOWN"); // existing contract: no refundTransactionStatus → not definitive
        // Filter by operation: the cold cache also logs a grant under this correlation id.
        const refunds = await getLogs({ ...REFUND, correlationId: "corr-REFUND-FAIL" });
        expect(refunds).toHaveLength(1);
        expect(refunds[0]).toMatchObject({ event: "response", ok: false, httpStatus: 400 });
        expect(refunds[0].body).toMatchObject({ externalCode: "1024" });
    });

    it("D: exports refund (4) and refund status (5) after the three payment sections", async () => {
        answerRefunds(refundBody);
        await runTransaction("corr-REFUND-TXT");
        await bkashRefund({ paymentId: "PID1001", trxId: "TRX9Z8Y7X6W", amount: 100, reason: "x", sku: "s" }, refundCtx("corr-REFUND-TXT"));
        await bkashRefundStatus("PID1001", "TRX9Z8Y7X6W", refundCtx("corr-REFUND-TXT"));
        await awaitBkashApiLogWrites();
        const txt = formatBkashLogTxt(await getLogs({ correlationId: "corr-REFUND-TXT" }), "correlationId=corr-REFUND-TXT");
        const at = [
            "1. GRANT TOKEN API RESPONSE",
            "2. CREATE PAYMENT API RESPONSE",
            "3. EXECUTE PAYMENT API RESPONSE",
            "4. REFUND API RESPONSE",
            "5. REFUND STATUS API RESPONSE",
        ].map((t) => txt.indexOf(t));
        expect(at.every((i) => i >= 0)).toBe(true);
        expect([...at].sort((a, b) => a - b)).toEqual(at);
        expect(txt).not.toContain("OTHER bKash API CALLS");
        expect(txt).toContain('"refundTrxId": "RFTRX0001"');
        expect(txt).not.toContain(ID_TOKEN);
        expect(txt).not.toContain(REFRESH_TOKEN);
        expect(txt).not.toContain(APP_SECRET);
    });
});
