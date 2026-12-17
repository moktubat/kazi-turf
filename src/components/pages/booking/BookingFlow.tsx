"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CalendarDays, CalendarSearch } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { ApiError, api, isAbort } from "@/lib/api";
import { formatTime } from "@/lib/format";
import { toggleCell } from "@/lib/selection";
import type { Cell } from "@/server/availability";
import type { Quote } from "@/server/pricing";
import type { AvailabilityResponse, BookingDto } from "@/types/booking";
import { ConfirmStep, type FlowUser } from "./ConfirmStep";
import { FilterBar, type FlowVenue } from "./FilterBar";
import { SlotTable } from "./SlotTable";
import { Stepper } from "./Stepper";
import { SummaryBar } from "./SummaryBar";
import { SummaryCard, type Amounts, type SelectionInfo } from "./SummaryCard";
import DateStrip from "./DateStrip";
import { addDays, slotLengthMinutes, toMinutes } from "@/lib/time";
import { advanceDue, advanceRuleAt, type AdvanceRule, type SportAdvance } from "@/lib/advance";

export interface FlowInitial {
    sport: string;
    date: string;
    pitchId?: string;
    slot?: string; // "19:30" Asia/Dhaka
    restore: boolean; // no URL filters: use remembered sport
}

interface Sel {
    pitchId: string | null;
    cellStarts: string[];
}

type QuoteState = { status: "idle" | "loading" | "ready" | "error"; quote?: Quote; error?: string };

const STORE_KEY = "kt:finder:sport"; // same key as the Home finder

export function BookingFlow({
    venue,
    initial,
    minDate,
    maxDate,
    user,
    policy,
}: {
    venue: FlowVenue;
    initial: FlowInitial;
    minDate: string;
    maxDate: string;
    user: FlowUser | null;
    /** advanceBySport: each sport's own day / night advance (Setup → Venue). */
    policy: { advanceBySport: Record<string, SportAdvance>; holdMinutes: number; slotMinutes: number };
}) {
    const router = useRouter();

    const [sport, setSport] = useState(initial.sport);
    const [date, setDate] = useState(initial.date);

    const [data, setData] = useState<AvailabilityResponse | null>(null);
    const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
    const [loadError, setLoadError] = useState("");
    const [refreshing, setRefreshing] = useState(false);

    const [sel, setSel] = useState<Sel>({ pitchId: null, cellStarts: [] });
    const [pitchFilter, setPitchFilter] = useState<string>("");
    const [quoteState, setQuoteState] = useState<QuoteState>({ status: "idle" });
    const [step, setStep] = useState<1 | 2>(1);
    const [hold, setHold] = useState<BookingDto | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    const abortRef = useRef<AbortController | null>(null);
    const preselected = useRef(false);
    // Moving between steps replaces the content under the focused button, so focus
    // goes to the step title instead of being dropped to <body>.
    const headingRef = useRef<HTMLHeadingElement>(null);
    const focusHeading = () => requestAnimationFrame(() => headingRef.current?.focus({ preventScroll: true }));

    /* ---------- availability ---------- */
    const load = useCallback(
        async (silent = false) => {
            abortRef.current?.abort();
            const ctrl = new AbortController();
            abortRef.current = ctrl;
            if (silent) setRefreshing(true);
            else setStatus("loading");

            try {
                const qs = new URLSearchParams({ sport, date });
                const res = await api<AvailabilityResponse>(`/api/availability?${qs}`, { signal: ctrl.signal });
                setData(res);
                setStatus("ready");
            } catch (e) {
                if (isAbort(e)) return;
                setLoadError(e instanceof ApiError ? e.message : "Could not load slots.");
                // Keep showing the last good data on a silent refresh failure.
                if (!silent) setStatus("error");
            } finally {
                if (abortRef.current === ctrl) setRefreshing(false);
            }
        },
        [sport, date]
    );

    // are not synchronous within the effect body.
    useEffect(() => {
        queueMicrotask(() => load());
        return () => abortRef.current?.abort();
    }, [load]);

    /* ---------- remembered context ---------- */
    useEffect(() => {
        if (!initial.restore) return;
        try {
            const saved = localStorage.getItem(STORE_KEY);
            if (saved && venue.sports.includes(saved)) queueMicrotask(() => setSport(saved));
        } catch { /* storage unavailable */ }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    function remember(s: string) {
        try { localStorage.setItem(STORE_KEY, s); } catch { /* ignore */ }
    }

    /* ---------- filter handlers (reset selection, never lose filters on errors) ---------- */
    function resetSelection() {
        preselected.current = true;
        setSel({ pitchId: null, cellStarts: [] });
        setNotice(null);
    }

    function changeSport(s: string) {
        setSport(s);
        setData(null);
        resetSelection();
        setPitchFilter("");
        remember(s);
    }

    function changeDate(d: string) {
        setDate(d);
        setData(null);
        resetSelection();
    }

    /* ---------- deep-link preselect ---------- */
    useEffect(() => {
        if (!data || preselected.current || !initial.pitchId || !initial.slot) return;
        preselected.current = true;
        const p = data.pitches.find((x) => x.id === initial.pitchId);
        const cell = p?.cells.find((c) => c.start === initial.slot && c.status === "AVAILABLE");
        if (p && cell) queueMicrotask(() => setSel({ pitchId: p.id, cellStarts: [cell.cellStart] }));
    }, [data, initial.pitchId, initial.slot]);

    /* ---------- drop slots that were taken in the meantime ---------- */
    useEffect(() => {
        if (!data || step !== 1 || !sel.pitchId || sel.cellStarts.length === 0) return;
        const p = data.pitches.find((x) => x.id === sel.pitchId);
        const stillOpen = p
            ? sel.cellStarts.filter((s) => p.cells.find((c) => c.cellStart === s)?.status === "AVAILABLE")
            : [];
        if (stillOpen.length !== sel.cellStarts.length) {
            queueMicrotask(() => {
                setSel({ pitchId: stillOpen.length ? sel.pitchId : null, cellStarts: stillOpen });
                setNotice("A slot you picked was just taken. Your filters are kept. Pick another time.");
            });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [data]);

    /* ---------- live server quote ---------- */
    useEffect(() => {
        if (!sel.pitchId || sel.cellStarts.length === 0) {
            queueMicrotask(() => setQuoteState({ status: "idle" }));
            return;
        }
        queueMicrotask(() => setQuoteState((s) => ({ status: "loading", quote: s.quote })));
        const ctrl = new AbortController();
        const t = setTimeout(async () => {
            try {
                const r = await api<{ quote: Quote }>("/api/quote", {
                    method: "POST",
                    signal: ctrl.signal,
                    body: JSON.stringify({ pitchId: sel.pitchId, cellStarts: sel.cellStarts }),
                });
                setQuoteState({ status: "ready", quote: r.quote });
            } catch (e) {
                if (isAbort(e)) return;
                if (e instanceof ApiError && e.code === "SLOT_UNAVAILABLE") {
                    setNotice(e.message);
                    load(true);
                }
                setQuoteState({ status: "error", error: e instanceof ApiError ? e.message : "Could not price this slot." });
            }
        }, 150);
        return () => {
            clearTimeout(t);
            ctrl.abort();
        };
    }, [sel, load]);

    /* ---------- derived ---------- */
    const info: SelectionInfo | null = useMemo(() => {
        if (!data || !sel.pitchId || sel.cellStarts.length === 0) return null;
        const p = data.pitches.find((x) => x.id === sel.pitchId);
        if (!p) return null;
        const cells = sel.cellStarts
            .map((s) => p.cells.find((c) => c.cellStart === s))
            .filter((c): c is Cell => !!c)
            .sort((a, b) => a.cellStart.localeCompare(b.cellStart));
        if (cells.length === 0) return null;
        return {
            pitchName: p.name,
            facilities: p.facilities ?? [],
            sport: p.sport,
            date,
            start: cells[0].start,
            end: cells[cells.length - 1].end,
            slotCount: cells.length,
            // Sum each slot's real length: fields can use different slot lengths.
            minutes: cells.reduce((m, c) => m + slotLengthMinutes(c.start, c.end), 0),
        };
    }, [data, sel, date]);

    // Estimated totals from the per-cell prices we already have. Used as a
    // fallback while the live quote is loading, or if it ever fails — so the
    // summary never shows ৳— when the user has clearly selected a slot.
    const estimate = useMemo(() => {
        if (!data || !sel.pitchId || sel.cellStarts.length === 0) return null;
        const p = data.pitches.find((x) => x.id === sel.pitchId);
        if (!p) return null;
        let subtotal = 0;
        let originalSubtotal = 0;
        for (const s of sel.cellStarts) {
            const c = p.cells.find((cell) => cell.cellStart === s);
            if (!c) continue;
            subtotal += c.price;
            originalSubtotal += c.originalPrice;
        }
        return subtotal > 0 ? { subtotal, originalSubtotal } : null;
    }, [data, sel]);

    // --- Sport-wise, time-based advance: the selected sport's own day / night percentage.
    // The server quote is the source of truth; this preview uses the same rule
    // (lib/advance) so the numbers match while the quote is loading.
    const sportAdv = policy.advanceBySport[info?.sport ?? sport] ?? policy.advanceBySport[sport];
    const displayRule: AdvanceRule =
        quoteState.status === "ready" && quoteState.quote
            ? quoteState.quote.advanceType === "FIXED"
                ? { type: "FIXED", value: quoteState.quote.advanceFixedAmount ?? 0 }
                : { type: "PERCENT", value: quoteState.quote.advancePercent }
            : sportAdv && info
                ? advanceRuleAt(sportAdv, toMinutes(info.start))
                : { type: "PERCENT", value: sportAdv?.advancePercent ?? 0 };
    const displayAdvancePercent = displayRule.type === "PERCENT" ? displayRule.value : 0;
    const displayAdvanceLabel = displayRule.type === "FIXED" ? "fixed amount" : undefined;

    // After the hold exists, show the server's saved amounts, not the preview.
    // While the quote is loading or has failed, fall back to the per-cell estimate
    // so the user always sees a real number.
    const amounts: Amounts | null = hold
        ? {
            subtotal: hold.subtotal,
            originalSubtotal: hold.originalSubtotal,
            vat: hold.vatAmount,
            vatRate: hold.vatRatePercent,
            total: hold.total,
            advance: hold.advanceAmount,
            balance: hold.balanceAmount,
        }
        : quoteState.status === "ready" && quoteState.quote && quoteState.quote.total > 0
            ? {
                subtotal: quoteState.quote.subtotal,
                originalSubtotal: quoteState.quote.originalSubtotal,
                vat: quoteState.quote.vat,
                vatRate: quoteState.quote.vatRatePercent,
                total: quoteState.quote.total,
                advance: quoteState.quote.advance,
                balance: quoteState.quote.balance,
            }
            : estimate
                ? {
                    subtotal: estimate.subtotal,
                    originalSubtotal: estimate.originalSubtotal,
                    vat: 0,
                    vatRate: null,
                    total: estimate.subtotal,
                    advance: advanceDue(estimate.subtotal, displayRule),
                    balance: estimate.subtotal - advanceDue(estimate.subtotal, displayRule),
                }
                : null;

    const quoteLoading = quoteState.status === "loading";
    const canContinue = !!info && !!amounts && !quoteLoading && quoteState.status !== "error";
    const visiblePitches = pitchFilter
        ? data?.pitches.filter((p) => p.id === pitchFilter) ?? []
        : data?.pitches ?? [];
    const hasOpen = visiblePitches.some((p) => p.cells.some((c) => c.status === "AVAILABLE")) ?? false;

    // One-tap date list: today (minDate) through the end of the booking window.
    const dates = useMemo(() => {
        const list: string[] = [];
        for (let d = minDate; ; d = addDays(d, 1)) {
            list.push(d);
            if (d >= maxDate) break;
        }
        return list;
    }, [minDate, maxDate]);

    /* ---------- actions ---------- */
    function onToggle(pitchId: string, cell: Cell) {
        const pitch = data?.pitches.find((p) => p.id === pitchId);
        if (!pitch) return;
        setNotice(null);
        setSel((s) => {
            const current = s.pitchId === pitchId ? s.cellStarts : [];
            const next = toggleCell(current, pitch.cells, cell, pitch.maxConsecutiveSlots);
            return { pitchId: next.length ? pitchId : null, cellStarts: next };
        });
    }

    function goConfirm() {
        if (!canContinue) return;
        setStep(2);
        window.scrollTo({ top: 0 });
        focusHeading();
    }

    async function goBack() {
        if (hold) {
            try {
                await api(`/api/bookings/${encodeURIComponent(hold.code)}`, { method: "DELETE" });
            } catch {
                /* the hold expires on its own */
            }
            setHold(null);
        }
        setStep(1);
        focusHeading();
        load(true);
    }

    function taken(message: string) {
        setHold(null);
        setStep(1);
        setNotice(message);
        load();
    }

    function pickAgain() {
        setHold(null);
        setStep(1);
        resetSelection();
        setNotice("Your hold expired. Pick a slot again.");
        load();
    }

    /* ---------- render ---------- */
    return (
        <>
            <div className="bg-evergreen text-white">
                <div className="mx-auto max-w-main space-y-4 px-4 py-6 md:py-8">
                    <Stepper step={step} />
                    <div className="flex flex-wrap items-end justify-between gap-3">
                        <div>
                            <p className="mb-1 flex items-center gap-2 font-heading text-xs font-bold uppercase tracking-[0.18em] text-emerald">
                                <span aria-hidden className="h-0.5 w-6 bg-emerald" />
                                {step === 1 ? "Live slot availability" : "Step 2 · Pay"}
                            </p>
                            <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-extrabold text-white outline-none md:text-3xl">
                                {step === 1 ? "Choose your slot" : "Confirm & pay"}
                            </h1>
                        </div>
                        {step === 1 && (
                            <div className="flex flex-wrap items-center gap-2 text-sm">
                                <span className="inline-flex items-center gap-1.5 rounded-full bg-surface/15 px-3 py-1.5 font-semibold text-white">
                                    <CalendarDays size={14} aria-hidden /> {date}
                                </span>
                                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald px-3 py-1.5 font-semibold text-evergreen">
                                    {sport}
                                </span>
                            </div>
                        )}
                    </div>
                </div>
            </div>
            <div className="mx-auto max-w-main px-4 py-6 pb-32 lg:pb-10">
                <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
                    <div className="min-w-0 space-y-5">
                        {step === 1 && (
                            <>
                                <FilterBar
                                    venue={venue}
                                    sport={sport}
                                    date={date}
                                    minDate={minDate}
                                    maxDate={maxDate}
                                    pitches={data?.pitches.map((p) => ({ id: p.id, name: p.name, format: p.format }))}
                                    pitchFilter={pitchFilter}
                                    refreshing={refreshing}
                                    onSport={changeSport}
                                    onDate={changeDate}
                                    onPitch={setPitchFilter}
                                    onRefresh={() => load(true)}
                                />

                                {/* Date strip — one-tap date switching under the filter bar */}
                                <DateStrip dates={dates} value={date} today={minDate} onChange={changeDate} />

                                {notice && (
                                    <p role="alert" className="flex items-start gap-2 rounded-xl bg-held-soft p-3 text-sm font-medium text-held">
                                        <AlertTriangle size={18} aria-hidden className="mt-0.5 shrink-0" /> {notice}
                                    </p>
                                )}

                                <p className="text-sm text-evergreen/80" aria-live="polite">
                                    {refreshing
                                        ? "Refreshing slots…"
                                        : data
                                            ? `Last updated ${formatTime(data.updatedAt)}`
                                            : "Loading slots…"}
                                </p>

                                {status === "loading" && !data && <SlotSkeleton />}

                                {status === "error" && !data && (
                                    <Card className="space-y-3" role="alert">
                                        <p className="font-semibold">{loadError}</p>
                                        <Button onClick={() => load()}>Try again</Button>
                                    </Card>
                                )}

                                {data && data.pitches.length === 0 && (
                                    <Card>
                                        <p className="font-semibold">No pitches for this sport yet.</p>
                                    </Card>
                                )}

                                {data && data.pitches.length > 0 && (
                                    <>
                                        {!hasOpen && (
                                            <Card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                                                <p className="font-semibold">
                                                    {pitchFilter
                                                        ? "No slots are available for this pitch on this date."
                                                        : "No slots are available for this date."}
                                                </p>
                                                {data.nextAvailableDate ? (
                                                    <Button variant="outline" onClick={() => changeDate(data.nextAvailableDate!)}>
                                                        <CalendarSearch size={18} aria-hidden /> Next available
                                                    </Button>
                                                ) : (
                                                    <p className="text-sm text-evergreen/70">Nothing open in the booking window.</p>
                                                )}
                                            </Card>
                                        )}
                                        <SlotTable
                                            pitches={visiblePitches}
                                            selectedPitchId={sel.pitchId}
                                            selected={sel.cellStarts}
                                            onToggle={onToggle}
                                            showTabs={!pitchFilter}
                                        />
                                    </>
                                )}
                            </>
                        )}

                        {step === 2 && info && sel.pitchId && (
                            <ConfirmStep
                                info={info}
                                amounts={amounts}
                                loading={quoteLoading}
                                advancePercent={displayAdvancePercent}
                                advanceLabel={displayAdvanceLabel}
                                user={user}
                                selection={{ pitchId: sel.pitchId, cellStarts: sel.cellStarts }}
                                hold={hold}
                                onBack={goBack}
                                onHeld={setHold}
                                onTaken={taken}
                                onPickAgain={pickAgain}
                                onAuthed={() => router.refresh()}
                                onConfirmed={(code) => router.push(`/book?booking=${encodeURIComponent(code)}`)}
                            />
                        )}
                    </div>

                    {/* Desktop: sticky summary */}
                    <aside className="hidden lg:block">
                        <div className="sticky top-20 space-y-3">
                            <SummaryCard
                                info={info}
                                amounts={amounts}
                                loading={quoteLoading}
                                advancePercent={displayAdvancePercent}
                                advanceLabel={displayAdvanceLabel}
                                error={quoteState.error}
                            />
                            {step === 1 && (
                                <Button size="lg" className="w-full" disabled={!canContinue} onClick={goConfirm}>
                                    Continue
                                </Button>
                            )}
                        </div>
                    </aside>
                </div>

                {/* Phone: sticky summary bar for Step 1 (Step 2 renders its own action bar) */}
                {step === 1 && (
                    <SummaryBar
                        total={amounts?.total ?? null}
                        detail={
                            info
                                ? `${info.pitchName} · ${info.start}–${info.end}${amounts ? (amounts.advance > 0 ? ` · ${displayAdvancePercent}% advance` : " · No advance") : ""}`
                                : "Pick a slot to continue"
                        }
                        disabled={!canContinue}
                        onContinue={goConfirm}
                    />
                )}
            </div>
        </>
    );
}

function SlotSkeleton() {
    return (
        <div role="status" aria-busy className="space-y-2">
            <span className="sr-only">Loading slots…</span>
            {Array.from({ length: 10 }).map((_, i) => (
                <div key={i} aria-hidden className="h-14 animate-pulse rounded-xl bg-evergreen/10" />
            ))}
        </div>
    );
}