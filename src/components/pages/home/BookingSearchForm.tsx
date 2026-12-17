"use client";
import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { addDays } from "@/lib/time";
import { formatTime12 } from "@/lib/format";
import type { Branch, Pitch, Policies } from "@/types";

const label = "block text-xs font-bold uppercase tracking-wider text-evergreen/60";
const control = "mt-1 block w-full min-w-0 cursor-pointer bg-transparent text-base font-semibold text-evergreen outline-none";
// The controls drop their own outline; the whole cell shows focus instead (ring + tint).
const cell = "rounded-2xl px-4 py-3 transition-colors focus-within:bg-mint/70 focus-within:ring-2 focus-within:ring-teal hover:bg-mint/50";

export function BookingSearchForm({
    sport,
    today,
    policies,
    pitches: pitchesProp,
    onInteract,
}: {
    sport: string;
    today: string;
    venue: Branch;
    policies: Policies;
    pitches?: Pitch[];
    onInteract?: () => void;
}) {
    const router = useRouter();
    const maxDate = addDays(today, policies.bookingHorizonDays);
    const uid = useId();

    // Lenient status check: if status is missing, assume active (defensive — the in-memory
    // array should always have status, but older cached entries might not).
    const sportPitches = (pitchesProp ?? []).filter(
        (p) => p.sport === sport && (p.status === "ACTIVE" || p.status === undefined)
    );

    const [pitchId, setPitchId] = useState("");
    const [date, setDate] = useState(today);
    const [slot, setSlot] = useState("");

    // 24-hour turf: slot start times follow the chosen field's own slot length
    // ("Any pitch": the shared length if all fields agree, else the default).
    const picked = sportPitches.find((p) => p.id === pitchId);
    const lengths = [...new Set(sportPitches.map((p) => p.slotMinutes).filter(Boolean))];
    const slotMinutes = picked?.slotMinutes ?? (lengths.length === 1 ? lengths[0] : policies.slotMinutes);
    const openMin = 0;
    const closeMin = 24 * 60;

    const times: string[] = [];
    for (let m = openMin; m < closeMin; m += slotMinutes) {
        const h = Math.floor(m / 60);
        const min = m % 60;
        times.push(`${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`);
    }

    function onSubmit(e: React.FormEvent) {
        e.preventDefault();
        const params = new URLSearchParams({ sport, date });
        if (pitchId) params.set("pitch", pitchId);
        if (slot) params.set("slot", slot);
        router.push(`/book?${params.toString()}`);
    }

    return (
        <form
            onSubmit={onSubmit}
            className="grid gap-2 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_auto] lg:items-center lg:gap-2"
            aria-label="Find available slots"
        >
            <div className={`${cell} lg:rounded-r-none`}>
                <label htmlFor={`${uid}-pitch`} className={label}>Pitch</label>
                <select id={`${uid}-pitch`} value={pitchId} onChange={(e) => { setPitchId(e.target.value); onInteract?.(); }} className={control}>
                    <option value="">Any pitch</option>
                    {sportPitches.map((p) => (
                        <option key={p.id} value={p.id}>
                            {p.format ? `${p.name} · ${p.format}` : p.name}
                        </option>
                    ))}
                </select>
            </div>

            <div className={`${cell} lg:rounded-none lg:border-l lg:border-evergreen/10`}>
                <label htmlFor={`${uid}-date`} className={label}>Date</label>
                <input
                    id={`${uid}-date`}
                    type="date"
                    value={date}
                    min={today}
                    max={maxDate}
                    onChange={(e) => { setDate(e.target.value || today); onInteract?.(); }}
                    className={control}
                />
            </div>

            <div className={`${cell} lg:rounded-none lg:border-l lg:border-evergreen/10`}>
                <label htmlFor={`${uid}-slot`} className={label}>Time slot</label>
                <select id={`${uid}-slot`} value={slot} onChange={(e) => { setSlot(e.target.value); onInteract?.(); }} className={control}>
                    <option value="">Any time</option>
                    {times.map((t) => (
                        <option key={t} value={t}>
                            {formatTime12(t)}
                        </option>
                    ))}
                </select>
            </div>

            <button
                type="submit"
                className="mt-1 inline-flex min-h-14 items-center justify-center gap-2 rounded-2xl bg-teal px-8 font-heading text-base font-bold text-white transition-colors hover:bg-evergreen sm:col-span-2 lg:col-span-1 lg:mt-0 lg:ml-2"
            >
                <Search size={20} aria-hidden /> Search
            </button>
        </form>
    );
}