import { formatBDT, formatDateLong, formatTime12, isPayableAmount } from "@/lib/format";

export interface SelectionInfo {
    pitchName: string;
    facilities?: string[];
    sport: string;
    date: string;
    start: string;
    end: string;
    slotCount: number;
    minutes: number;
}

export interface Amounts {
    subtotal: number;
    // Price before any date-range discount/surcharge — same as subtotal when no adjustment.
    originalSubtotal: number;
    vat: number;
    vatRate: number | null;
    total: number;
    advance: number;
    balance: number;
}

function Row({ label, value, strong }: { label: string; value: React.ReactNode; strong?: boolean }) {
    return (
        <div className={`flex items-baseline justify-between gap-4 ${strong ? "font-bold" : ""}`}>
            <dt className={strong ? "" : "text-evergreen/80"}>{label}</dt>
            <dd className="text-right font-semibold">{value}</dd>
        </div>
    );
}

export function SummaryCard({
    info,
    amounts,
    loading,
    advancePercent,
    advanceLabel,
    error,
}: {
    info: SelectionInfo | null;
    amounts: Amounts | null;
    loading: boolean;
    advancePercent: number;
    /** Overrides the "(30%)" label, e.g. "fixed amount" for a fixed-taka advance. */
    advanceLabel?: string;
    error?: string;
}) {
    const adjustment = amounts ? amounts.originalSubtotal - amounts.subtotal : 0; // + saved, − extra

    return (
        <section aria-label="Booking summary" className="overflow-hidden rounded-2xl border border-evergreen/10 bg-surface shadow-sm">
            <div className="bg-evergreen px-5 py-3">
                <h2 className="text-lg font-bold text-white">Your booking</h2>
            </div>
            <div className="space-y-4 p-5">

                {!info ? (
                    <p className="text-sm text-evergreen/70">Select a slot to see the price.</p>
                ) : (
                    <>
                        <dl className="space-y-1.5 text-sm">
                            <Row label="Field" value={`${info.pitchName} · ${info.sport}`} />
                            {!!info.facilities?.length && <Row label="Facilities" value={info.facilities.join(", ")} />}
                            <Row label="Date" value={formatDateLong(info.date)} />
                            <Row label="Time" value={`${formatTime12(info.start)}–${formatTime12(info.end)}`} />
                            <Row label="Duration" value={`${info.minutes} min (${info.slotCount} ${info.slotCount === 1 ? "slot" : "slots"})`} />
                        </dl>

                        <hr className="border-evergreen/10" />

                        {error && !amounts ? (
                            <p role="alert" className="text-sm font-medium text-booked">{error}</p>
                        ) : !amounts ? (
                            <div role="status" aria-busy className="space-y-2">
                                <span className="sr-only">Loading price…</span>
                                <div aria-hidden className="h-4 w-full animate-pulse rounded bg-evergreen/10" />
                                <div aria-hidden className="h-4 w-2/3 animate-pulse rounded bg-evergreen/10" />
                            </div>
                        ) : (
                            // Several <dl>s inside one live region: a <dl> may only hold dt/dd groups,
                            // so the notes and the mint box sit between lists, not inside one.
                            <div className={`space-y-1.5 text-sm ${loading ? "opacity-70" : ""}`} aria-live="polite" aria-busy={loading}>
                                {loading && (
                                    <p className="text-xs font-medium text-evergreen/70">Updating price…</p>
                                )}
                                <dl>
                                <Row
                                    label="Subtotal"
                                    value={
                                        adjustment !== 0 ? (
                                            <span className="inline-flex flex-wrap items-baseline justify-end gap-x-2">
                                                <span className="font-medium text-evergreen/50 line-through">
                                                    {formatBDT(amounts.originalSubtotal)}
                                                </span>
                                                <span>{formatBDT(amounts.subtotal)}</span>
                                            </span>
                                        ) : (
                                            formatBDT(amounts.subtotal)
                                        )
                                    }
                                />
                                </dl>
                                {adjustment > 0 && (
                                    <p className="text-right text-xs font-semibold text-teal">
                                        You save {formatBDT(adjustment)} ({Math.round((adjustment / amounts.originalSubtotal) * 100)}% off)
                                    </p>
                                )}
                                {adjustment < 0 && (
                                    <p className="text-right text-xs font-semibold text-held">
                                        Includes {formatBDT(-adjustment)} {Math.round((-adjustment / amounts.subtotal) * 100)}% surcharge
                                    </p>
                                )}
                                <dl className="space-y-1.5">
                                {/* !! so a 0% rate never renders a stray "0" */}
                                {!!amounts.vatRate && amounts.vat > 0 && (
                                    <Row
                                        label={
                                            amounts.total === amounts.subtotal
                                                ? `Includes VAT (${amounts.vatRate}%)`
                                                : `VAT (${amounts.vatRate}%)`
                                        }
                                        value={formatBDT(amounts.vat)}
                                    />
                                )}
                                <Row label="Total" value={formatBDT(amounts.total)} strong />
                                </dl>
                                {/* The advance is set per sport (0–100% or a fixed ৳ amount). 0 = nothing online. */}
                                <dl className="my-2 rounded-xl bg-mint p-3">
                                    {amounts.advance === 0 && amounts.total > 0 ? (
                                        <>
                                            <Row label="Advance due now" value="No advance" strong />
                                            <Row label="Payable at venue" value={formatBDT(amounts.balance)} />
                                        </>
                                    ) : (
                                        <>
                                            <Row
                                                label={`Advance due now (${advanceLabel ?? `${advancePercent}%`})`}
                                                value={isPayableAmount(amounts.advance) ? formatBDT(amounts.advance) : "৳—"}
                                                strong
                                            />
                                            <Row
                                                label="Balance payable at venue"
                                                value={amounts.balance === 0 ? formatBDT(0) : isPayableAmount(amounts.balance) ? formatBDT(amounts.balance) : "৳—"}
                                            />
                                        </>
                                    )}
                                </dl>
                            </div>
                        )}
                    </>
                )}
            </div>
        </section>
    );
}