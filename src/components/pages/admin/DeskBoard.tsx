"use client";
import { useState } from "react";
import { CalendarPlus, LogIn, LogOut, Wrench } from "lucide-react";
import { cn } from "@/lib/cn";
import { formatBDT, formatTime12 } from "@/lib/format";
import type { BoardCell, BoardPitch } from "@/types/admin";
import { Tabs } from "@/components/ui/Tabs";
import { SLOT_GRID, SlotCells, SlotLegend, SlotTableHead, statusLook, type SlotLook } from "../booking/SlotTable";

// Desk-only states, in the same badge style as the Book page statuses.
const CHECKED_IN: SlotLook = { label: "Checked in", icon: LogIn, badge: "bg-mint text-teal" };
const CHECKED_IN_DUE: SlotLook = {
    label: "Checked in · Due",
    icon: LogIn,
    badge: "bg-mint text-teal ring-2 ring-inset ring-booked/60",
};
const CHECKED_OUT: SlotLook = { label: "Checked out", icon: LogOut, badge: "bg-teal/15 text-teal" };

/** Arrow keys / Home / End move the selection in a tab list or radio group and focus the new item. */
function moveWithKeys<T extends string>(e: React.KeyboardEvent, ids: T[], current: T, select: (id: T) => void, domId: (id: T) => string) {
    const i = ids.indexOf(current);
    let next = i;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (i + 1) % ids.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (i - 1 + ids.length) % ids.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = ids.length - 1;
    else return;
    e.preventDefault();
    select(ids[next]);
    document.getElementById(domId(ids[next]))?.focus();
}

function Row({ cell, mode, onOpen }: { cell: BoardCell; mode: "book" | "manage"; onOpen: () => void }) {
    const bk = cell.booking;
    const available = cell.status === "AVAILABLE";
    // Tappable: open slots, anything with a booking, staff blocks and manual holds.
    // An online HELD cell (customer is paying) has a booking attached and opens that instead.
    const interactive =
        available || !!bk || cell.status === "MAINTENANCE" || (cell.status === "HELD" && !bk);
    const checkedIn = bk?.bookingStatus === "CHECKED_IN";
    const checkedOut = bk?.bookingStatus === "COMPLETED";
    // Checked in without paying the balance yet: money still to collect.
    const checkedInDue = checkedIn && (bk?.balanceDue ?? 0) > 0;
    const base = checkedOut ? CHECKED_OUT : checkedInDue ? CHECKED_IN_DUE : checkedIn ? CHECKED_IN : statusLook[cell.status];
    // Tell a staff hold apart from a customer's online hold (they pay within minutes).
    const label =
        !checkedIn && !checkedOut && cell.status === "HELD" ? (bk ? "Held · customer paying" : "Held by staff") : base.label;

    const columns = (
        <SlotCells
            cell={cell}
            look={{ ...base, label }}
            wrapStatus
            detail={
                bk ? (
                    <>
                        <p className="truncate text-xs font-medium text-evergreen">{bk.customerName}</p>
                        {bk.balanceDue > 0 && <p className="text-xs font-bold text-booked">Due {formatBDT(bk.balanceDue)}</p>}
                    </>
                ) : cell.reason ? (
                    <p className="truncate text-xs">{cell.reason}</p>
                ) : null
            }
        />
    );

    // Same rows as the Book page table (see SlotRow in SlotTable).
    if (!interactive) {
        return (
            <div className={cn(SLOT_GRID, "bg-evergreen/[0.03] text-evergreen/60 last:rounded-b-2xl")}>
                {columns}
                <div className="hidden px-3 py-3 text-sm font-medium md:block">{label}</div>
            </div>
        );
    }

    return (
        <div
            role="button"
            tabIndex={0}
            aria-label={`${formatTime12(cell.start)} to ${formatTime12(cell.end)}, ${label}${bk ? `, ${bk.customerName}, ${bk.code}` : ""}${cell.reason ? `, ${cell.reason}` : ""}`}
            onClick={onOpen}
            onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onOpen();
                }
            }}
            className={cn(
                SLOT_GRID,
                // The panel clips its overflow, so the focus ring is drawn inside the row.
                "group cursor-pointer transition-colors last:rounded-b-2xl hover:bg-mint/50 focus-visible:-outline-offset-2",
                !available && "bg-evergreen/[0.03] text-evergreen/60"
            )}
        >
            {columns}
            {/* Visual cue only: the whole row is the button, so no nested control here. */}
            <div aria-hidden className="hidden px-3 py-3 md:block">
                {available ? (
                    <span className="inline-flex min-h-9 items-center gap-1.5 whitespace-nowrap rounded-lg bg-teal px-3 font-heading text-sm font-semibold text-white transition-colors group-hover:bg-evergreen">
                        {mode === "manage" ? "Hold / block" : "Book Now"}
                    </span>
                ) : (
                    <span className="whitespace-nowrap text-sm font-medium">{bk ? "View booking" : "Manage slot"}</span>
                )}
            </div>
        </div>
    );
}

const MODES: { id: "book" | "manage"; label: string; hint: string; icon: React.ElementType }[] = [
    { id: "book", label: "Add walk-in booking", hint: "Tap an open slot to book it for a customer at the counter. To hold or block a slot instead, switch to Hold or maintenance.", icon: CalendarPlus },
    {
        id: "manage",
        label: "Hold or maintenance",
        hint: "Tap a slot to hold it or block it for maintenance. No booking is created and customers cannot book it. Tap a held or maintenance slot to release it.",
        icon: Wrench,
    },
];

export function DeskBoard({
    pitches,
    mode,
    onModeChange,
    onAvailable,
    onBooking,
    onBlock,
}: {
    pitches: BoardPitch[];
    mode: "book" | "manage";
    onModeChange: (m: "book" | "manage") => void;
    onAvailable: (pitchId: string, cell: BoardCell) => void;
    onBooking: (code: string) => void;
    onBlock: (pitchId: string, cell: BoardCell) => void;
}) {
    const [activeId, setActiveId] = useState<string>(pitches[0]?.id ?? "");
    const active = pitches.find((p) => p.id === activeId) ?? pitches[0];
    const current = MODES.find((m) => m.id === mode) ?? MODES[0];

    if (!active) return null;

    // Passed hours (status PAST, no booking) are skipped: they only lengthen the
    // board. Earlier bookings keep showing — they carry a claim, so their status
    // is BOOKED / MAINTENANCE etc., never PAST.
    const cells = active.cells.filter((c) => c.status !== "PAST");

    return (
        <div className="space-y-5">
            {/* What does a tap do? */}
            <div className="space-y-2">
                <p className="text-sm font-semibold">Tap a slot to:</p>
                <div role="radiogroup" aria-label="Tap a slot to" className="grid gap-2 sm:grid-cols-2">
                    {MODES.map((m) => {
                        const on = m.id === mode;
                        const Icon = m.icon;
                        return (
                            <button
                                key={m.id}
                                type="button"
                                role="radio"
                                id={`desk-mode-${m.id}`}
                                aria-checked={on}
                                tabIndex={on ? 0 : -1}
                                onClick={() => onModeChange(m.id)}
                                onKeyDown={(e) => moveWithKeys(e, MODES.map((x) => x.id), mode, onModeChange, (id) => `desk-mode-${id}`)}
                                className={cn(
                                    "flex min-h-12 items-center gap-2 rounded-xl border-2 px-4 text-left font-heading text-sm font-bold transition-colors",
                                    on ? "border-teal bg-teal text-white shadow-md" : "border-evergreen/15 bg-surface text-evergreen hover:border-teal"
                                )}
                            >
                                <Icon size={18} aria-hidden /> {m.label}
                            </button>
                        );
                    })}
                </div>
                <p className="text-xs text-evergreen/70" aria-live="polite">{current.hint}</p>
            </div>

            {/* Field tabs. Up / Down also move between fields, on top of the shared tabs' own keys. */}
            {pitches.length > 1 && (
                <div
                    onKeyDown={(e) => {
                        if (e.key === "ArrowUp" || e.key === "ArrowDown")
                            moveWithKeys(e, pitches.map((p) => p.id), active.id, setActiveId, (id) => `tab-${id}`);
                    }}
                >
                    <Tabs
                        label="Select pitch"
                        items={pitches.map((p) => ({ id: p.id, label: p.name }))}
                        value={active.id}
                        onChange={setActiveId}
                        className="scrollbar-thin"
                    />
                </div>
            )}

            <SlotLegend
                label="Board legend"
                items={[
                    { ...statusLook.AVAILABLE, label: mode === "manage" ? "Available: tap to hold or block" : "Available: tap to add a walk-in" },
                    { ...statusLook.HELD, label: "Held (by staff, or a customer paying online)" },
                    statusLook.BOOKED,
                    CHECKED_IN,
                    { ...CHECKED_IN_DUE, label: "Checked in · Due (balance not paid)" },
                    { ...CHECKED_OUT, label: "Checked out (payment complete)" },
                    statusLook.MAINTENANCE,
                ]}
            />

            {/* Active pitch only */}
            <section
                key={active.id}
                role="tabpanel"
                id={`panel-${active.id}`}
                {...(pitches.length > 1 ? { "aria-labelledby": `tab-${active.id}` } : { "aria-label": active.name })}
                className="overflow-hidden rounded-2xl border border-evergreen/10 bg-surface shadow-sm"
            >
                <div className="flex flex-wrap items-baseline gap-x-3 px-4 pt-4">
                    {/* h2: the page's h1 is "Staff Desk"; there is no h2 in between */}
                    <h2 className="text-base font-bold">{active.name}</h2>
                    <p className="text-sm text-evergreen/70">
                        {active.sport} · {active.format}
                        {active.maxConsecutiveSlots > 1 && ` · up to ${active.maxConsecutiveSlots} consecutive slots`}
                    </p>
                </div>
                {cells.length === 0 ? (
                    <p className="p-8 text-center text-sm text-evergreen/70">No slots left to show for this day.</p>
                ) : (
                    <>
                        <SlotTableHead />
                        <div className="divide-y divide-evergreen/10">
                            {cells.map((c) => (
                                <Row
                                    key={c.cellStart}
                                    cell={c}
                                    mode={mode}
                                    onOpen={() => {
                                        // A customer's booking or online hold always opens the booking: staff
                                        // slot management never touches customer bookings.
                                        if (c.booking) onBooking(c.booking.code);
                                        else if (c.status === "AVAILABLE") (mode === "manage" ? onBlock : onAvailable)(active.id, c);
                                        else if (c.status === "MAINTENANCE" || c.status === "HELD") onBlock(active.id, c);
                                    }}
                                />
                            ))}
                        </div>
                    </>
                )}
            </section>
        </div>
    );
}