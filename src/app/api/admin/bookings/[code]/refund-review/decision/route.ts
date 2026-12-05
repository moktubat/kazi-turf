// Super Admin decides a refund review: approve (with the explicit eligible amount and the
// rule that produced it) or reject. This ONLY records the decision — no money moves here,
// and bKash is never contacted from this route.
import type { NextRequest } from "next/server";
import { refundDecisionSchema } from "@/schemas/admin";
import { superAdminGuard } from "@/server/admin/superGuard";
import { decideRefund } from "@/server/admin/refunds";
import { handleError, ok, readJson } from "@/server/http";

export async function POST(req: NextRequest) {
    try {
        const user = await superAdminGuard(req, true);
        const input = refundDecisionSchema.parse(await readJson(req));
        return ok({ refund: await decideRefund(user, input.recordId, input) });
    } catch (e) {
        return handleError(e);
    }
}
