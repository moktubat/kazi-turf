// @vitest-environment happy-dom
// DeskBoard (2026-11-17): passed hours hidden, Book page table layout, a plain tap (no long press / ⋯
// button) routed by mode, and the updated walk-in hint.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DeskBoard } from "@/components/pages/admin/DeskBoard";
import type { BoardCell, BoardPitch } from "@/types/admin";

afterEach(cleanup);

const c = (h: number, status: BoardCell["status"], extra: Partial<BoardCell> = {}): BoardCell => ({
    pitchId: "p1", cellStart: `2026-11-18T${String(h).padStart(2, "0")}:00:00.000Z`,
    start: `${String(h).padStart(2, "0")}:00`, end: `${String(h + 1).padStart(2, "0")}:00`,
    status, price: 1500, originalPrice: 1500, hasDiscount: false, tier: "Peak", ...extra,
});
const pitch = (cells: BoardCell[], id = "p1", name = "Football"): BoardPitch => ({
    id, name, sport: "Football", format: "5 vs 5", maxConsecutiveSlots: 3, cells,
});

function setup(pitches: BoardPitch[], mode: "book" | "manage" = "book") {
    const props = { onModeChange: vi.fn(), onAvailable: vi.fn(), onBooking: vi.fn(), onBlock: vi.fn() };
    const r = render(<DeskBoard pitches={pitches} mode={mode} {...props} />);
    return { ...props, ...r };
}

const slotButtons = () => screen.queryAllByRole("button").filter((b) => /\bto\b/.test(b.getAttribute("aria-label") ?? ""));

describe("DeskBoard", () => {
    it("hides passed hours but keeps earlier bookings", () => {
        setup([pitch([
            c(8, "PAST"),
            c(9, "BOOKED", { booking: { code: "KZ1", customerName: "Rahim", bookingStatus: "CONFIRMED", paymentStatus: "PAID", balanceDue: 0 } }),
            c(10, "AVAILABLE"),
        ])]);
        const labels = slotButtons().map((b) => b.getAttribute("aria-label"));
        expect(labels).toHaveLength(2);
        expect(labels.some((l) => l!.includes("8:00 AM"))).toBe(false);
        expect(labels.some((l) => l!.includes("Rahim"))).toBe(true);
    });

    it("says so when every slot has passed", () => {
        setup([pitch([c(8, "PAST"), c(9, "PAST")])]);
        expect(screen.getByText("No slots left to show for this day.")).toBeTruthy();
        expect(slotButtons()).toHaveLength(0);
    });

    it("lays slots out as the Book page table", () => {
        setup([pitch([
            c(10, "AVAILABLE"),
            c(11, "BOOKED", { booking: { code: "KZ1", customerName: "Rahim", bookingStatus: "CONFIRMED", paymentStatus: "PAID", balanceDue: 0 } }),
        ])]);
        for (const h of ["Time Slot", "Price", "Status", "Action"]) expect(screen.getByText(h)).toBeTruthy();
        const [open, booked] = slotButtons();
        for (const row of [open, booked]) {
            expect(row.className).toContain("grid-cols");
            expect(row.className).toContain("last:rounded-b-2xl");
        }
        expect(open.textContent).toContain("10:00 AM - 11:00 AM");
        expect(open.textContent).toContain("Book Now");
        expect(booked.textContent).toContain("View booking");
    });

    it("Enter and Space open a slot; other keys do not", () => {
        const p = pitch([c(10, "AVAILABLE")]);
        const { onAvailable } = setup([p]);
        const [row] = slotButtons();
        expect(row.tabIndex).toBe(0);
        fireEvent.keyDown(row, { key: "Enter" });
        fireEvent.keyDown(row, { key: " " });
        fireEvent.keyDown(row, { key: "a" });
        expect(onAvailable).toHaveBeenCalledTimes(2);
        expect(onAvailable).toHaveBeenCalledWith("p1", p.cells[0]);
    });

    it("a claimed slot with no booking to open is not a button", () => {
        setup([pitch([c(10, "BOOKED")])]);
        expect(slotButtons()).toHaveLength(0);
    });

    it("arrow keys (including Up / Down) move between field tabs one at a time", () => {
        setup([pitch([c(10, "AVAILABLE")], "p1", "A"), pitch([c(10, "AVAILABLE")], "p2", "B"), pitch([c(10, "AVAILABLE")], "p3", "C")]);
        const selected = () => screen.getAllByRole("tab").find((t) => t.getAttribute("aria-selected") === "true")!;
        fireEvent.keyDown(selected(), { key: "ArrowDown" });
        expect(selected().textContent).toBe("B");
        fireEvent.keyDown(selected(), { key: "ArrowRight" });
        expect(selected().textContent).toBe("C");
        fireEvent.keyDown(selected(), { key: "ArrowUp" });
        expect(selected().textContent).toBe("B");
        expect(document.activeElement).toBe(selected());
    });

    it("has no long-press / ⋯ hold button on open slots any more", () => {
        setup([pitch([c(10, "AVAILABLE")])]);
        expect(screen.queryByRole("button", { name: /^Hold or block/ })).toBeNull();
    });

    it("book mode: a tap on an open slot starts a walk-in", () => {
        const p = pitch([c(10, "AVAILABLE")]);
        const { onAvailable, onBlock } = setup([p]);
        fireEvent.click(slotButtons()[0]);
        expect(onAvailable).toHaveBeenCalledWith("p1", p.cells[0]);
        expect(onBlock).not.toHaveBeenCalled();
    });

    it("manage mode: a tap on an open slot opens hold / maintenance", () => {
        const p = pitch([c(10, "AVAILABLE")]);
        const { onAvailable, onBlock } = setup([p], "manage");
        fireEvent.click(slotButtons()[0]);
        expect(onBlock).toHaveBeenCalledWith("p1", p.cells[0]);
        expect(onAvailable).not.toHaveBeenCalled();
    });

    it("a booking opens the booking; a staff hold opens the block panel", () => {
        const { onBooking, onBlock } = setup([pitch([
            c(10, "BOOKED", { booking: { code: "KZ9", customerName: "Karim", bookingStatus: "CONFIRMED", paymentStatus: "PARTIALLY_PAID", balanceDue: 500 } }),
            c(11, "HELD", { reason: "Team practice" }),
        ])], "manage");
        const [booked, held] = slotButtons();
        fireEvent.click(booked);
        expect(onBooking).toHaveBeenCalledWith("KZ9");
        fireEvent.click(held);
        expect(onBlock).toHaveBeenCalledTimes(1);
        expect(screen.getByText("Due ৳500")).toBeTruthy();
    });

    it("a checked-in booking with money owed reads 'Checked in · Due'; a paid one reads 'Checked in'", () => {
        setup([pitch([
            c(10, "BOOKED", { booking: { code: "KT-DUE", customerName: "Jitu", bookingStatus: "CHECKED_IN", paymentStatus: "PARTIALLY_PAID", balanceDue: 1700 } }),
            c(11, "BOOKED", { booking: { code: "KT-PAID", customerName: "Nabil", bookingStatus: "CHECKED_IN", paymentStatus: "PAID", balanceDue: 0 } }),
        ])]);
        const [due, paid] = slotButtons();
        expect(due.getAttribute("aria-label")).toContain("Checked in · Due");
        const badge = screen.getByText("Checked in · Due").className;
        expect(badge).toContain("bg-held-soft");
        expect(badge).not.toContain("ring");
        expect(due.textContent).toContain("Due ৳1,700");
        expect(paid.getAttribute("aria-label")).toContain("Checked in,");
        expect(paid.getAttribute("aria-label")).not.toContain("Due");
    });

    it("the walk-in hint points to Hold or maintenance", () => {
        setup([pitch([c(10, "AVAILABLE")])]);
        expect(screen.getByText(/To hold or block a slot instead, switch to Hold or maintenance\./)).toBeTruthy();
    });

    it("switching the field tab shows that field's slots", () => {
        setup([pitch([c(10, "AVAILABLE")], "p1", "Football"), pitch([c(14, "AVAILABLE"), c(15, "AVAILABLE")], "p2", "Cricket")]);
        expect(slotButtons()).toHaveLength(1);
        fireEvent.click(screen.getByRole("tab", { name: /Cricket/ }));
        expect(slotButtons()).toHaveLength(2);
    });
});
