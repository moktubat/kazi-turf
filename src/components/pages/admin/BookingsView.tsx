"use client";
import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, Download } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { CopyButton } from "@/components/ui/CopyButton";
import { Input, Select } from "@/components/ui/Field";
import { SideSheet } from "@/components/ui/SideSheet";
import { BookingStatusBadge, PaymentStatusBadge } from "@/components/ui/StatusBadge";
import { countLabel } from "@/lib/adminMessages";
import { ApiError, api, isAbort } from "@/lib/api";
import type { BookingListFilters } from "@/lib/bookingFilters";
import { formatBDT, formatDateLong, formatTime12 } from "@/lib/format";
import { bkashTrxIds } from "@/lib/formatAdmin";
import type { Role } from "@/types";
import type { AdminBookingDto } from "@/types/admin";
import { BookingPanel } from "./BookingPanel";

const BOOKING = [
    ["PENDING_PAYMENT", "Awaiting payment"],
    ["CONFIRMED", "Confirmed"],
    ["CHECKED_IN", "Checked in"],
    ["COMPLETED", "Checked out"],
    ["CANCELLED", "Cancelled"],
    ["EXPIRED", "Expired"],
] as const;

const STATUS_PILLS: ReadonlyArray<readonly [string, string]> = [["", "All"], ...BOOKING];

const PAYMENT = [
    ["NOT_STARTED", "Not paid"],
    ["PENDING", "Payment processing"],
    ["PARTIALLY_PAID", "Advance paid"],
    ["PAID", "Fully paid"],
    ["FAILED", "Payment failed"],
    ["CANCELLED", "Payment cancelled"],
    ["REFUND_PENDING", "Refund pending"],
    ["REFUNDED", "Refunded"],
] as const;

type Page = { bookings: AdminBookingDto[]; total: number; page: number; pages: number };

export function BookingsView({
    role,
    initial,
    defaults,
}: {
    role: Role;
    /** Filters the page opened with (may come from a link, e.g. Needs Attention). */
    initial: BookingListFilters;
    /** What "Clear filters" goes back to. */
    defaults: BookingListFilters;
}) {
    const [from, setFrom] = useState(initial.from);
    const [to, setTo] = useState(initial.to);
    const [bookingStatus, setBookingStatus] = useState<string>(initial.bookingStatus);
    const [paymentStatus, setPaymentStatus] = useState<string>(initial.paymentStatus);
    const [source, setSource] = useState("");
    const [q, setQ] = useState("");
    const [requestOnly, setRequestOnly] = useState(initial.requestOnly);
    // Numbered pagination: 25 bookings per page, Previous / Next move between pages.
    const [page, setPage] = useState(1);

    // `initial` is recomputed from the URL on every navigation, but the filter
    // state above only reads it on the first mount, so arriving through another
    // link (Needs Attention "view all", the desk's open-request link) while this
    // page is already mounted kept the first-visited filters until a reload.
    // Adopt `initial` whenever its values actually change — same reset the
    // Clear filters button does, but to the newly linked filters. Local edits
    // keep winning in between, because they never change the URL.
    const initialKey = JSON.stringify(initial);
    const [lastInitialKey, setLastInitialKey] = useState(initialKey);
    if (initialKey !== lastInitialKey) {
        setLastInitialKey(initialKey);
        setFrom(initial.from);
        setTo(initial.to);
        setBookingStatus(initial.bookingStatus);
        setPaymentStatus(initial.paymentStatus);
        setSource("");
        setQ("");
        setRequestOnly(initial.requestOnly);
        setPage(1);
    }

    const [rows, setRows] = useState<AdminBookingDto[] | null>(null);
    const [total, setTotal] = useState(0);
    const [pages, setPages] = useState(1);
    const [loadedKey, setLoadedKey] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [openCode, setOpenCode] = useState<string | null>(null);
    const [reload, setReload] = useState(0);

    const params = useMemo(() => {
        const p = new URLSearchParams();
        if (from) p.set("from", from);
        if (to) p.set("to", to);
        if (bookingStatus) p.set("bookingStatus", bookingStatus);
        if (paymentStatus) p.set("paymentStatus", paymentStatus);
        if (source) p.set("source", source);
        if (q.trim().length >= 3) p.set("q", q.trim());
        if (requestOnly) p.set("request", "open");
        p.set("page", String(page));
        return p.toString();
    }, [from, to, bookingStatus, paymentStatus, source, q, requestOnly, page]);

    // The CSV export gets every booking, so it never carries a page number.
    const exportParams = useMemo(() => {
        const p = new URLSearchParams(params);
        p.delete("page");
        return p.toString();
    }, [params]);

    // Loading = the list on screen is not for the current filters yet (first load, a filter
    // change or a refresh after an action). Derived, so the effect never sets state synchronously.
    const key = `${params}#${reload}`;
    const loading = loadedKey !== key;

    useEffect(() => {
        const ctrl = new AbortController();
        const t = setTimeout(async () => {
            try {
                const r = await api<Page>(`/api/admin/bookings?${params}`, { signal: ctrl.signal });
                setRows(r.bookings);
                setTotal(r.total);
                setPages(r.pages);
                setError(null);
            } catch (e) {
                if (isAbort(e)) return;
                setError(e instanceof ApiError ? e.message : "Could not load bookings.");
            }
            setLoadedKey(key);
        }, 250);
        return () => {
            clearTimeout(t);
            ctrl.abort();
        };
    }, [params, key]);

    function goToPage(p: number) {
        setPage(Math.min(Math.max(1, p), pages || 1));
    }

    function clear() {
        setFrom(defaults.from);
        setTo(defaults.to);
        setBookingStatus(defaults.bookingStatus);
        setPaymentStatus(defaults.paymentStatus);
        setSource("");
        setQ("");
        setRequestOnly(defaults.requestOnly);
        setPage(1);
    }

    const sourceBadge = (s: AdminBookingDto["source"]) => (
        <Badge tone={s === "counter" ? "info" : "neutral"}>{s === "counter" ? "Counter" : "Online"}</Badge>
    );

    // The verified bKash trxID(s), truncated on screen; the copy button copies the full value.
    // Several successful bKash payments: the first is shown, the rest are counted (all in the drawer).
    const paymentReference = (b: AdminBookingDto) => {
        const ids = bkashTrxIds(b.payments);
        if (ids.length === 0) return <span className="text-evergreen/60">—<span className="sr-only"> No bKash payment</span></span>;
        return (
            <div className="flex items-center gap-0.5">
                <span className="min-w-0 max-w-[8.5rem] truncate font-mono text-xs font-semibold" title={ids[0]}>{ids[0]}</span>
                <CopyButton value={ids[0]} label={`bKash transaction ID ${ids[0]}`} />
                {ids.length > 1 && <span className="shrink-0 text-xs text-evergreen/70" title={ids.slice(1).join(", ")}>+{ids.length - 1}</span>}
            </div>
        );
    };

    return (
        <div className="space-y-5">
            <Card className="space-y-4">
                <div role="group" aria-label="Booking status" className="scrollbar-thin flex gap-2 overflow-x-auto pb-1">
                    {STATUS_PILLS.map(([v, l]) => (
                        <button
                            key={v || "all"}
                            type="button"
                            aria-pressed={bookingStatus === v}
                            onClick={() => {
                                setBookingStatus(v);
                                setPage(1);
                            }}
                            className={`min-h-11 shrink-0 rounded-full border px-4 text-sm font-semibold transition-colors ${bookingStatus === v
                                ? "border-teal bg-mint text-teal"
                                : "border-evergreen/15 text-evergreen/80 hover:border-teal"
                                }`}
                        >
                            {l}
                        </button>
                    ))}
                </div>
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    <Input label="From" type="date" value={from} onChange={(e) => { setFrom(e.target.value); setPage(1); }} />
                    <Input label="To" type="date" value={to} onChange={(e) => { setTo(e.target.value); setPage(1); }} />
                    <Select label="Source" value={source} onChange={(e) => { setSource(e.target.value); setPage(1); }}>
                        <option value="">Online and counter</option>
                        <option value="online">Online</option>
                        <option value="counter">Counter</option>
                    </Select>
                    <Select label="Payment status" value={paymentStatus} onChange={(e) => { setPaymentStatus(e.target.value); setPage(1); }}>
                        <option value="">All</option>
                        {PAYMENT.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                    </Select>
                    <div className="sm:col-span-2">
                        <Input label="Search" type="search" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Code, phone, name or bKash TrxID" hint="Type at least 3 characters." />
                    </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <label className="flex min-h-11 items-center gap-3 text-sm font-medium">
                        <input type="checkbox" className="size-5 accent-teal" checked={requestOnly} onChange={(e) => { setRequestOnly(e.target.checked); setPage(1); }} />
                        Only bookings with an open customer request
                    </label>
                    <div className="flex flex-wrap gap-2">
                        <Button variant="ghost" onClick={clear}>Clear filters</Button>
                        {role === "SUPER_ADMIN" && (
                            <a
                                href={`/api/admin/bookings/export?${exportParams}`}
                                className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border-2 border-teal px-4 font-heading text-sm font-semibold text-teal hover:bg-mint"
                            >
                                <Download size={18} aria-hidden /> Export CSV
                            </a>
                        )}
                    </div>
                </div>
            </Card>

            <p className="text-sm text-evergreen/80" aria-live="polite">
                {loading ? "Loading…" : rows ? countLabel(rows.length, total, page, pages) : ""}
            </p>

            {error && <p role="alert" className="rounded-xl bg-booked-soft p-3 text-sm font-medium text-booked">{error}</p>}

            {loading && !rows && !error && (
                <div role="status" aria-label="Loading bookings" className="space-y-3">
                    {Array.from({ length: 4 }).map((_, i) => (
                        <div key={i} className="h-16 animate-pulse rounded-xl bg-evergreen/10" />
                    ))}
                </div>
            )}

            {rows && rows.length === 0 && !loading && (
                <Card className="flex flex-col items-center gap-3 text-center">
                    <p className="text-sm text-evergreen/70">No bookings match these filters.</p>
                    <Button variant="outline" onClick={clear}>Clear filters</Button>
                </Card>
            )}

            {rows && rows.length > 0 && (
                <>
                    {/* Desktop table */}
                    <div className="scrollbar-thin hidden overflow-x-auto rounded-2xl border border-evergreen/10 bg-surface shadow-sm md:block">
                        <table className="w-full min-w-[56rem] text-left text-sm">
                            <caption className="sr-only">Bookings</caption>
                            <thead>
                                <tr className="border-b border-evergreen/10 text-xs uppercase tracking-wide text-evergreen/70">
                                    {["Code", "When", "Customer", "Field", "Status", "Total", "Source", "Payment Reference"].map((h) => (
                                        <th key={h} scope="col" className="px-3 py-3 font-semibold">{h}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {rows.map((b) => (
                                    <tr key={b.code} className="border-b border-evergreen/5 align-top transition-colors last:border-0 hover:bg-mint/30">
                                        <th scope="row" className="px-3 py-3">
                                            <button type="button" onClick={() => setOpenCode(b.code)} className="min-h-11 font-mono font-bold text-teal underline underline-offset-2">
                                                {b.code}
                                            </button>
                                        </th>
                                        <td className="px-3 py-3">{formatDateLong(b.date)}<span className="block text-xs text-evergreen/70">{formatTime12(b.start)}–{formatTime12(b.end)}</span></td>
                                        <td className="px-3 py-3">{b.customerName}<span className="block text-xs text-evergreen/70">{b.phone}</span></td>
                                        <td className="px-3 py-3">{b.pitchName}<span className="block text-xs text-evergreen/70">{b.sport}</span></td>
                                        <td className="px-3 py-3">
                                            <div className="flex flex-col items-start gap-1.5">
                                                <BookingStatusBadge status={b.bookingStatus} />
                                                <PaymentStatusBadge status={b.paymentStatus} paid={b.advancePaid} />
                                                {b.changeRequest && <Badge tone="held">Request open</Badge>}
                                            </div>
                                        </td>
                                        <td className="px-3 py-3 font-semibold">
                                            {formatBDT(b.total)}
                                            {b.balanceDue > 0 && <span className="block text-xs font-semibold text-booked">Due {formatBDT(b.balanceDue)}</span>}
                                        </td>
                                        <td className="px-3 py-3">{sourceBadge(b.source)}</td>
                                        <td className="px-3 py-1.5">{paymentReference(b)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>

                    {/* Mobile cards */}
                    <ul className="space-y-3 md:hidden">
                        {rows.map((b) => (
                            <li key={b.code}>
                                <button
                                    type="button"
                                    onClick={() => setOpenCode(b.code)}
                                    aria-label={`Open booking ${b.code}, ${b.customerName}`}
                                    className="w-full space-y-2 rounded-2xl border border-evergreen/10 bg-surface p-4 text-left hover:border-teal"
                                >
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="min-w-0 truncate font-mono font-bold">{b.code}</span>
                                        {sourceBadge(b.source)}
                                    </div>
                                    <p className="break-words text-sm">{b.customerName} · {b.phone}</p>
                                    <p className="text-sm text-evergreen/80">{formatDateLong(b.date)} · {formatTime12(b.start)}–{formatTime12(b.end)} · {b.pitchName}</p>
                                    <div className="flex flex-wrap gap-2">
                                        <BookingStatusBadge status={b.bookingStatus} />
                                        <PaymentStatusBadge status={b.paymentStatus} paid={b.advancePaid} />
                                        {b.changeRequest && <Badge tone="held">Request open</Badge>}
                                    </div>
                                    <p className="text-sm font-semibold">
                                        {formatBDT(b.total)}
                                        {b.balanceDue > 0 && <span className="ml-2 font-semibold text-booked">Due {formatBDT(b.balanceDue)}</span>}
                                    </p>
                                    {bkashTrxIds(b.payments).length > 0 && (
                                        <p className="break-all text-xs text-evergreen/80">
                                            bKash TrxID <span className="font-mono font-semibold text-evergreen">{bkashTrxIds(b.payments).join(", ")}</span>
                                        </p>
                                    )}
                                </button>
                            </li>
                        ))}
                    </ul>

                    {/* Pagination: 25 per page, Previous / Next with the page counter. */}
                    {pages > 1 && (
                        <nav className="flex items-center justify-center gap-2" aria-label="Bookings pages">
                            <Button variant="outline" onClick={() => goToPage(page - 1)} disabled={page <= 1 || loading} aria-label="Previous page">
                                <ChevronLeft size={18} aria-hidden /> Previous
                            </Button>
                            <span className="min-w-28 text-center text-sm font-semibold">
                                Page {page} of {pages}
                            </span>
                            <Button variant="outline" onClick={() => goToPage(page + 1)} disabled={page >= pages || loading} aria-label="Next page">
                                Next <ChevronRight size={18} aria-hidden />
                            </Button>
                        </nav>
                    )}
                </>
            )}

            <SideSheet open={!!openCode} onClose={() => setOpenCode(null)} title="Booking">
                {openCode && <BookingPanel key={openCode} code={openCode} role={role} onChanged={() => setReload((n) => n + 1)} />}
            </SideSheet>
        </div>
    );
}