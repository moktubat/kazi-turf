// Loads one transaction's persisted bKash API logs PLUS the original token-issuing responses.
//
// bKash asked us to reuse a Grant Token for ~55 minutes, so most payments never call the Grant
// Token API themselves: their create/execute logs carry only the `tokenRef` (a random issuance
// reference, never the token) of the cached token they used. This follows that reference back
// to the grant (and, across refreshes, through each refresh-token response to the grant that
// started the chain) so the export can show the actual Grant Token response for every payment.
import "server-only";
import { BkashApiLogModel } from "@/models";
import { plainAll } from "@/server/db/util";
import type { BkashApiLog } from "./bkashLogTypes";

const ISSUER_OPERATION = /auth\/(grant|refresh)-token/;
const MAX_HOPS = 10; // refresh chains are short (≤ 2 refreshes/hour); this only guards bad data

export interface BkashLogBundle {
    /** The records matching the filter itself. */
    records: BkashApiLog[];
    /** Grant/refresh responses that issued a token these records used, logged under ANOTHER
     *  filter match (i.e. the token was issued earlier and reused from cache). Oldest first. */
    linkedTokenIssuers: BkashApiLog[];
}

const load = async (where: Record<string, unknown>) =>
    plainAll<BkashApiLog>(await BkashApiLogModel.find(where).sort({ ts: 1, _id: 1 }).lean());

export async function findBkashLogsWithTokenOrigin(field: "correlationId" | "invoice" | "paymentId", value: string): Promise<BkashLogBundle> {
    const records = await load({ [field]: value });
    const own = new Set(records.map((r) => r.id));
    const linked = new Map<string, BkashApiLog>();
    const seen = new Set<string>();
    let refs = [...new Set(records.map((r) => r.tokenRef).filter((r): r is string => !!r))];

    for (let hop = 0; hop < MAX_HOPS && refs.length > 0; hop++) {
        refs.forEach((r) => seen.add(r));
        const issuers = (await load({ tokenRef: { $in: refs } })).filter((r) => ISSUER_OPERATION.test(r.operation ?? ""));
        for (const i of issuers) if (!own.has(i.id)) linked.set(i.id, i);
        refs = [...new Set(issuers.map((i) => i.parentTokenRef).filter((r): r is string => !!r && !seen.has(r)))];
    }

    const linkedTokenIssuers = [...linked.values()].sort((a, b) => a.ts.localeCompare(b.ts));
    return { records, linkedTokenIssuers };
}
