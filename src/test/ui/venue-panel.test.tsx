// @vitest-environment happy-dom
// Venue section (2026-12-08): with several sports the tabs read "All, Football, Badminton",
// "All" is selected first and lists every field of the active sports.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { Branch, Pitch, SportConfig } from "@/types";

const pitches: Pitch[] = [];
vi.mock("@/server/availability", () => ({ getBranchPitches: () => pitches }));
vi.mock("@/components/pages/home/PitchCard", () => ({
    PitchCard: ({ pitch }: { pitch: Pitch }) => <article data-testid="pitch">{pitch.name}</article>,
}));

import { VenuePanel } from "@/components/pages/home/VenuePanel";

afterEach(() => {
    cleanup();
    pitches.length = 0;
});

const pitch = (id: string, sport: string): Pitch => ({
    id, branchId: "bogura", name: id, sport, format: "", dimensions: "", surface: "", openTime: "00:00",
    closeTime: "24:00", slotMinutes: 90, maxConsecutiveSlots: 2, facilities: [], image: null, status: "ACTIVE",
});
const sport = (name: string, active = true): SportConfig => ({ id: name.toLowerCase(), name, image: "", active });
const venue = (sportConfigs: SportConfig[]): Branch => ({
    id: "bogura", name: "Kazi", slug: "kazi", address: "", phone: "", whatsapp: "", mapUrl: "", hours: "",
    status: "ACTIVE", sports: sportConfigs.map((s) => s.name), sportConfigs,
});

const tabs = () => within(screen.getByRole("group", { name: "Browse by sport" })).getAllByRole("button");
const visibleCards = () => screen.getAllByTestId("pitch").filter((el) => !el.closest("[hidden]")).map((el) => el.textContent);

describe("VenuePanel sport tabs", () => {
    it("puts All first, selected, with every active sport's fields", () => {
        pitches.push(pitch("Pitch A", "Football"), pitch("Court 1", "Badminton"), pitch("Court 2", "Badminton"), pitch("Net", "Cricket"));
        render(<VenuePanel venue={venue([sport("Football"), sport("Badminton"), sport("Cricket", false)])} />);

        expect(tabs().map((b) => b.textContent)).toEqual(["All3", "Football1", "Badminton2"]);
        expect(tabs()[0].getAttribute("aria-pressed")).toBe("true");
        expect(visibleCards()).toEqual(["Pitch A", "Court 1", "Court 2"]); // inactive Cricket left out
    });

    it("switching to a sport shows only that sport's fields", () => {
        pitches.push(pitch("Pitch A", "Football"), pitch("Court 1", "Badminton"));
        render(<VenuePanel venue={venue([sport("Football"), sport("Badminton")])} />);

        fireEvent.click(screen.getByRole("button", { name: /Badminton/ }));
        expect(visibleCards()).toEqual(["Court 1"]);
        fireEvent.click(screen.getByRole("button", { name: /All/ }));
        expect(visibleCards()).toEqual(["Pitch A", "Court 1"]);
    });

    it("a single sport shows its fields with no tabs and no All", () => {
        pitches.push(pitch("Pitch A", "Football"));
        render(<VenuePanel venue={venue([sport("Football")])} />);

        expect(screen.queryByRole("group", { name: "Browse by sport" })).toBeNull();
        expect(visibleCards()).toEqual(["Pitch A"]);
    });
});
