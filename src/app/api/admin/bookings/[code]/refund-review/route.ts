// Refund review audit trail for one booking. GET lists the records; POST opens a new
// review (Super Admin only) that freezes the slot times, request timestamp and the money
// actually received. Opening a review never moves money and never calls bKash.
import type { NextRequest } from "next/server";
import { superAdminGuard } from "@/server/admin/superGuard";
import { listRefundReviews, openRefundReview } from "@/server/admin/refunds";
import { handleError, ok } from "@/server/http";

type Ctx = { params: Promise<{ code: string }> };

export async function GET(req: NextRequest, { params }: Ctx) {
    try {
        await superAdminGuard(req, false);
        const { code } = await params;
        return ok({ refunds: await listRefundReviews(code) });
    } catch (e) {
        return handleError(e);
    }
}

export async function POST(req: NextRequest, { params }: Ctx) {
    try {
        const user = await superAdminGuard(req, true);
        const { code } = await params;
        return ok({ refund: await openRefundReview(user, code) }, 201);
    } catch (e) {
        return handleError(e);
    }
}
