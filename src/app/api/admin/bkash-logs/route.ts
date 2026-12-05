// Super-Admin-only retrieval/export of the persisted bKash API logs (bkash_api_logs).
// GET /api/admin/bkash-logs?correlationId=…            → JSON list
// GET /api/admin/bkash-logs?invoice=…&format=txt       → bkash-sandbox-transaction-log.txt
// (correlationId / invoice / paymentId — one is required; never an unscoped dump.)
// Nothing here is public or unauthenticated: superAdminGuard enforces session + role, and the
// bodies were already sanitized before persistence, so no token or credential can appear.
import type { NextRequest } from "next/server";
import { connection, NextResponse } from "next/server";
import { plainAll } from "@/server/db/util";
import { handleError } from "@/server/http";
import { superAdminGuard } from "@/server/admin/superGuard";
import { BkashApiLogModel } from "@/models";
import { formatBkashLogTxt } from "@/server/payments/bkashLogExport";
import type { BkashApiLog } from "@/server/payments/bkashLogTypes";

const idParam = (sp: URLSearchParams) => {
    const v = ["correlationId", "invoice", "paymentId"].map((k) => [k, sp.get(k)?.trim() ?? ""] as const).find(([, v]) => v);
    return v && /^[\w:.+-]{4,120}$/.test(v[1]) ? v : null;
};

export async function GET(req: NextRequest) {
    await connection();
    try {
        await superAdminGuard(req, false); // Super Admin only, never public

        const param = idParam(req.nextUrl.searchParams);
        if (!param) {
            return NextResponse.json(
                { error: "Provide exactly one of: correlationId, invoice or paymentId." },
                { status: 400 }
            );
        }
        const [field, value] = param;

        const docs = await BkashApiLogModel.find({ [field]: value })
            .sort({ ts: 1, _id: 1 }) // oldest first: the transaction reads grant → create → execute
            .lean<Record<string, unknown>[]>();
        const records = plainAll<BkashApiLog>(docs as unknown as Record<string, unknown>[]);

        const filterLabel = `${field}=${value}`;
        if (req.nextUrl.searchParams.get("format") === "txt") {
            const txt = formatBkashLogTxt(records, filterLabel);
            return new NextResponse(txt, {
                headers: {
                    "Content-Type": "text/plain; charset=utf-8",
                    "Content-Disposition": 'attachment; filename="bkash-sandbox-transaction-log.txt"',
                    "Cache-Control": "no-store",
                },
            });
        }
        return NextResponse.json({ filter: filterLabel, count: records.length, records }, { headers: { "Cache-Control": "no-store" } });
    } catch (e) {
        return handleError(e);
    }
}
