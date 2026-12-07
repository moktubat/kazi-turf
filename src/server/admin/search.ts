import "server-only";
import { BookingModel, ChangeRequestModel, PaymentModel, RefundRecordModel } from "@/models";
import { auditFor } from "@/server/audit";
import { assertBranchAccess } from "@/server/auth/guards";
import type { ServerUser } from "@/server/auth/session";
import { toDto } from "@/server/bookings";
import { settleExpired } from "@/server/bookings/expire";
import { connectDb } from "@/server/db/connect";
import { plainAll } from "@/server/db/util";
import type { AdminBookingDto, RefundSummaryDto } from "@/types/admin";
import type { RefundRecord } from "@/types/ops";
import type { BookingStatus, PaymentStatus } from "@/types";
import type { Booking } from "@/types/booking";
import { assertSuperAdmin, findBookingForStaff } from "./access";
import { toAdminDto, toAdminDtos } from "./dto";

export interface BookingFilters {
    from?: string;
    to?: string;
    branch?: string;
    bookingStatus?: BookingStatus;
    paymentStatus?: PaymentStatus;
    source?: "online" | "counter";
    q?: string;
    request?: "open";
    limit?: number;
    /** 1-based page number for the Bookings list. Wins over `before` unless both are given. */
    page?: number;
    /** Legacy keyset cursor from a previous page: "<startAt>|<bookingCode>" of its last row. */
    before?: string;
}

/** Newest first; bookingCode breaks ties so pages never overlap or skip a row. */
const ORDER = { startAt: -1, bookingCode: -1 } as const;
export const cursorOf = (b: Pick<Booking, "startAt" | "bookingCode">) => `${b.startAt}|${b.bookingCode}`;

/** The Bookings list shows at most 25 rows per page. */
export const BOOKINGS_PAGE_SIZE = 25;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** bKash trxIDs are short uppercase alphanumerics; anything else is never looked up. */
const TRX_QUERY = /^[A-Za-z0-9]{3,40}$/;

/**
 * Bookings whose SUCCESSFUL bKash payment has a trxID starting with the search text. Reads
 * the stored Payment records (providerTxnId), not the rows on screen. Prefix match on the
 * upper-cased text, constrained to string values so the partial providerTxnId index applies.
 */
async function bookingIdsByTrxId(raw: string): Promise<string[]> {
    if (!TRX_QUERY.test(raw)) return [];
    return PaymentModel.distinct("bookingId", {
        provider: "BKASH",
        status: "SUCCESS",
        providerTxnId: { $type: "string", $regex: `^${esc(raw.toUpperCase())}` },
    });
}

/** Branch scope only. Enforced here, so every caller gets it for free. */
function scopeQuery(user: ServerUser, f: BookingFilters): Record<string, unknown> {
    if (f.branch) assertBranchAccess(user, f.branch);
    const q: Record<string, unknown> = {};
    if (f.branch) q.branchId = f.branch;
    else if (user.role !== "SUPER_ADMIN") q.branchId = { $in: user.branchIds };
    return q;
}

/** Adds the filters, the search and the cursor to a scoped query. Shared by the list, the count and the CSV. */
async function applyFilters(q: Record<string, unknown>, f: BookingFilters): Promise<Record<string, unknown>> {
    if (f.from || f.to) q.date = { ...(f.from ? { $gte: f.from } : {}), ...(f.to ? { $lte: f.to } : {}) };
    // Expired holds are noise unless asked for, except when money moved: a payment that arrived
    // after the hold expired leaves an EXPIRED booking with a refund to make, and that must be findable.
    if (f.bookingStatus) q.bookingStatus = f.bookingStatus;
    else q.$nor = [{ bookingStatus: "EXPIRED", paymentStatus: { $nin: ["REFUND_PENDING", "REFUNDED"] } }];
    if (f.paymentStatus) q.paymentStatus = f.paymentStatus;
    if (f.source) q.source = f.source;
    if (f.request === "open") q.bookingCode = { $in: await ChangeRequestModel.distinct("bookingCode", { status: "OPEN" }) };

    const raw = f.q?.trim() ?? "";
    if (raw) {
        const digits = /^[\d\s+-]+$/.test(raw) ? raw.replace(/\D/g, "").replace(/^88/, "") : "";
        const or: Record<string, unknown>[] = [
            { bookingCode: { $regex: esc(raw.toUpperCase()) } },
            { customerName: { $regex: esc(raw), $options: "i" } },
        ];
        if (digits.length >= 3) or.push({ phone: { $regex: esc(digits) } });
        const byTrx = await bookingIdsByTrxId(raw);
        if (byTrx.length) or.push({ id: { $in: byTrx } });
        q.$or = or;
    }

    if (f.before) {
        const [startAt, code] = f.before.split("|");
        // Rows strictly after the cursor in ORDER. $and keeps it separate from the search $or.
        q.$and = [{ $or: [{ startAt: { $lt: startAt } }, { startAt, bookingCode: { $lt: code } }] }];
    }
    return q;
}

export async function filterBookings(user: ServerUser, f: BookingFilters, now: Date, limit: number): Promise<Booking[]> {
    const scope = scopeQuery(user, f);
    await connectDb();
    await settleExpired({ ...scope }, now);
    const q = await applyFilters(scope, f);

    // Page-based paging: skip everything before the requested page. The keyset cursor
    // (`before`), when present, is the tighter bound and keeps working on top of it.
    const skip = f.page && f.page > 1 ? (f.page - 1) * limit : 0;

    return plainAll<Booking>(await BookingModel.find(q).sort(ORDER).skip(skip).limit(limit).lean());
}

/** How many bookings match the same filters the page shows — for "Page 1 of 3 · 54 bookings". */
export async function countBookings(user: ServerUser, f: BookingFilters, now: Date): Promise<number> {
    // The same query filterBookings runs (scope, filters, search, cursor), but counted
    // instead of fetched. Expiry settling is skipped: settled rows change paymentStatus,
    // not the fields this count filters on.
    const scope = scopeQuery(user, f);
    await connectDb();
    return BookingModel.countDocuments(await applyFilters(scope, f));
}

export async function searchBookings(user: ServerUser, f: BookingFilters, now: Date = new Date()): Promise<AdminBookingDto[]> {
    const limit = Math.min(Math.max(f.limit ?? BOOKINGS_PAGE_SIZE, 1), BOOKINGS_PAGE_SIZE);
    const rows = await filterBookings(user, f, now, limit);
    return toAdminDtos(rows, user, now);
}

/**
 * One page of the Bookings list (25 rows max), with numbered pagination:
 * the total match count and the current/last page, so the UI can show
 * "Showing 25 of 54 bookings · Page 1 of 3" with Previous / Next buttons.
 */
export async function searchBookingsPage(
    user: ServerUser,
    f: BookingFilters,
    now: Date = new Date()
): Promise<{ bookings: AdminBookingDto[]; total: number; page: number; pages: number }> {
    const limit = Math.min(Math.max(f.limit ?? BOOKINGS_PAGE_SIZE, 1), BOOKINGS_PAGE_SIZE);
    // The total decides how many pages exist, then the requested page is clamped into
    // that range BEFORE the rows are fetched — a ?page=999 shows the last real page.
    const total = await countBookings(user, f, now);
    const pages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(Math.max(f.page ?? 1, 1), pages);
    const rows = await filterBookings(user, { ...f, page }, now, limit);
    return {
        bookings: await toAdminDtos(rows, user, now),
        total,
        page,
        pages,
    };
}

export async function getBookingDetail(user: ServerUser, code: string, now: Date = new Date()) {
    const b = await findBookingForStaff(user, code);
    const [booking, audit, refunds] = await Promise.all([
        toAdminDto(b, user, now),
        auditFor("BOOKING", b.bookingCode, 25),
        refundSummaries(b.bookingCode),
    ]);
    return { booking, audit, refunds };
}

type RefundDoc = Partial<Pick<RefundRecord, "approvedAmount" | "method" | "refundedAt" | "reference" | "decidedAt" | "createdAt">> &
    Pick<RefundRecord, "id" | "status">;

/**
 * Recorded refunds on a booking, newest first, as read-only summaries: kept apart from the
 * payment references. Only the safe fields are selected — the stored bKash request/response
 * bodies and error text never leave the server.
 */
async function refundSummaries(bookingCode: string): Promise<RefundSummaryDto[]> {
    const rows = await RefundRecordModel.find({ bookingCode })
        .select({ _id: 0, id: 1, status: 1, approvedAmount: 1, method: 1, refundedAt: 1, reference: 1, decidedAt: 1, createdAt: 1 })
        .sort({ createdAt: -1 })
        .lean<RefundDoc[]>();
    return rows.map((r) => ({
        id: r.id,
        status: r.status,
        approvedAmount: r.approvedAmount ?? null,
        method: r.method ?? null,
        refundedAt: r.refundedAt ?? null,
        reference: r.reference ?? null,
        decidedAt: r.decidedAt ?? null,
        createdAt: r.createdAt ?? null,
    }));
}

// CSV cells starting with = + - @ can run as formulas in spreadsheets. Neutralise them.
function cell(v: string | number): string {
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
}

export async function bookingsCsv(user: ServerUser, f: BookingFilters, now: Date = new Date()): Promise<string> {
    assertSuperAdmin(user);
    const header = [
        "Code", "Booking status", "Payment status", "Source", "Pitch", "Date", "Start", "End",
        "Customer", "Phone", "Total", "Advance paid", "Balance due", "Cancel reason", "Discount",
        "Additional charge", "Charge reason",
    ];
    const rows = (await filterBookings(user, f, now, 5000)).map((b) => {
        const d = toDto(b, now);
        return [
            d.code, d.bookingStatus, d.paymentStatus, b.source, d.pitchName, d.date, d.start, d.end,
            b.customerName, b.phone, d.total, d.advancePaid, d.balanceDue, b.cancelReason ?? "", d.discountAmount,
            d.additionalChargeAmount, d.additionalChargeReason ?? "",
        ];
    });
    return [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n");
}