// Refund execution — the only place money actually moves, always by explicit Super-Admin
// action on an approved review:
//   action "MANUAL"       — the venue paid the customer by hand; record it (reference required).
//   action "BKASH_API"    — trigger the bKash Refund API for the approved amount (reason required).
//   action "BKASH_STATUS" — ask bKash where a refund in PROCESSING stands (never re-triggers).
// Nothing here runs automatically: no cron, no callback, no booking action reaches these calls.
import type { NextRequest } from "next/server";
import { refundExecuteSchema } from "@/schemas/admin";
import { superAdminGuard } from "@/server/admin/superGuard";
import { completeManualRefund, executeBkashRefund, refreshBkashRefundStatus } from "@/server/admin/refunds";
import { handleError, ok, readJson } from "@/server/http";

export async function POST(req: NextRequest) {
    try {
        const user = await superAdminGuard(req, true);
        const input = refundExecuteSchema.parse(await readJson(req));
        const refund =
            input.action === "MANUAL"
                ? await completeManualRefund(user, input.recordId, { reference: input.reference!, note: input.note })
                : input.action === "BKASH_API"
                  ? await executeBkashRefund(user, input.recordId, { reason: input.reason!, note: input.note })
                  : await refreshBkashRefundStatus(user, input.recordId);
        return ok({ refund });
    } catch (e) {
        return handleError(e);
    }
}
