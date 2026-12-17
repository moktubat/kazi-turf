"use client";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Building2, Clock, FileText, LayoutGrid, Users } from "lucide-react";
import { cn } from "@/lib/cn";
import type { SetupData, SetupTab } from "@/types/setup";
import { VenueTab } from "./VenueTab";
import { PitchesTab } from "./PitchesTab";
import { PoliciesTab } from "./PoliciesTab";
import { RatesTab } from "./RatesTab";
import { StaffTab } from "./StaffTab";

const TABS: { id: SetupTab; label: string; icon: React.ElementType }[] = [
    { id: "venue", label: "Venue", icon: Building2 },
    { id: "pitches", label: "Fields", icon: LayoutGrid },
    { id: "rates", label: "Slots", icon: Clock },
    { id: "staff", label: "Staff", icon: Users },
    { id: "policies", label: "Policies", icon: FileText },
];

export function SetupView({ data, initialTab = "venue" }: { data: SetupData; initialTab?: SetupTab }) {
    // Only the tabs the server says this user may use (Staff with pitches.edit:
    // Fields + Slots). Venue / Staff / Policies save through Super-Admin-only
    // routes, so showing them to Staff only led to "Only a Super Admin" errors.
    const allowed = data.tabs;

    // Every tab's data arrives with the page (data.venue / pitches / rates /
    // staff / policies), so switching tabs is pure client state: instant, with
    // no server round trip and no skeleton. The ?tab= query stays in the address
    // bar via history.replaceState (integrated with the App Router), so deep
    // links and F5-still-opens-the-right-tab keep working without a navigation.
    const [tab, setTab] = useState<SetupTab>(
        allowed.includes(initialTab) ? initialTab : allowed[0] ?? "pitches"
    );

    // The tab can also change through the URL while this component stays
    // mounted: the sidebar's Setup children (Venue / Fields / …) are <Link>s to
    // /admin/setup?tab=…, so client-side navigation re-renders this component
    // with a new initialTab — but useState reads its initializer only on the
    // first mount, which left the page stuck on the first-visited tab until a
    // full reload. Follow the ?tab= query whenever it actually changes
    // (navigation, back/forward); in-page tab taps keep working as before
    // (changeTab below updates both state and the URL).
    const searchParams = useSearchParams();
    const urlTab = searchParams.get("tab");
    const [lastUrlTab, setLastUrlTab] = useState<string | null>(urlTab);
    if (urlTab !== lastUrlTab) {
        setLastUrlTab(urlTab);
        setTab(
            urlTab && allowed.includes(urlTab as SetupTab)
                ? (urlTab as SetupTab)
                : allowed[0] ?? "pitches"
        );
    }

    const navRef = useRef<HTMLElement>(null);

    useEffect(() => {
        const root = navRef.current;
        if (!root) return;
        const active = root.querySelector<HTMLElement>('[aria-selected="true"]');
        active?.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    }, [tab]);

    function changeTab(next: SetupTab) {
        setTab(next);
        const params = new URLSearchParams(window.location.search);
        if (next === allowed[0]) params.delete("tab");
        else params.set("tab", next);
        const qs = params.toString();
        window.history.replaceState(null, "", qs ? `?${qs}` : window.location.pathname);
    }

    const visible = TABS.filter(({ id }) => allowed.includes(id));

    // Arrow keys / Home / End move between tabs, as the shared Tabs component does.
    function onTabKey(e: React.KeyboardEvent, index: number) {
        let next = index;
        if (e.key === "ArrowRight") next = (index + 1) % visible.length;
        else if (e.key === "ArrowLeft") next = (index - 1 + visible.length) % visible.length;
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = visible.length - 1;
        else return;
        e.preventDefault();
        const id = visible[next].id;
        changeTab(id);
        navRef.current?.querySelector<HTMLElement>(`#tab-${id}`)?.focus();
    }

    return (
        <div className="space-y-5">

            <nav
                ref={navRef}
                aria-label="Setup sections"
                className="scrollbar-visible sticky top-16 z-20 -mx-4 flex snap-x snap-mandatory overflow-x-auto scroll-px-4 border-b border-evergreen/10 bg-canvas/95 px-4 py-2.5 backdrop-blur-md lg:hidden"
            >
                <ul role="tablist" aria-label="Setup sections" className="flex w-max gap-2">
                    {visible.map(({ id, label, icon: Icon }, i) => {
                        const active = tab === id;
                        return (
                            <li key={id} role="presentation" className="shrink-0 snap-center">
                                <button
                                    type="button"
                                    role="tab"
                                    id={`tab-${id}`}
                                    aria-selected={active}
                                    aria-controls={`panel-${id}`}
                                    tabIndex={active ? 0 : -1}
                                    onClick={() => changeTab(id)}
                                    onKeyDown={(e) => onTabKey(e, i)}
                                    className={cn(
                                        "inline-flex min-h-12 items-center gap-2 rounded-2xl border px-4 font-heading text-sm font-semibold transition-all",
                                        active
                                            ? "border-teal bg-teal text-white shadow-md"
                                            : "border-evergreen/10 bg-mint text-evergreen hover:border-teal/40 hover:bg-emerald/30"
                                    )}
                                >
                                    <Icon size={16} aria-hidden /> {label}
                                </button>
                            </li>
                        );
                    })}
                </ul>
            </nav>

            <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
                {tab === "venue" && data.venue && <VenueTab venue={data.venue} defaultAdvance={data.defaultAdvance} />}
                {tab === "pitches" && (
                    <PitchesTab
                        pitches={data.pitches}
                        slotMinutes={data.slotMinutes}
                        venueId={data.venue?.id}
                        venueSports={data.venue?.sports}
                    />
                )}
                {tab === "rates" && (
                    <RatesTab
                        rates={data.rates}
                        pitches={data.pitches}
                        coverage={data.coverage}
                        adjustments={data.adjustments}
                        today={data.today}
                    />
                )}
                {tab === "staff" && <StaffTab staff={data.staff} />}
                {tab === "policies" && data.policies && <PoliciesTab policies={data.policies} />}
            </div>
        </div>
    );
}