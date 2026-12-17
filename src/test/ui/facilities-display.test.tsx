// @vitest-environment happy-dom
// Each field's facilities show on the booking page (slot list + summary) and on the receipt.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { SlotTable } from "@/components/pages/booking/SlotTable";
import { SummaryCard } from "@/components/pages/booking/SummaryCard";
import { receiptHtml } from "@/lib/printReceipt";
import type { Cell } from "@/server/availability";
import type { PitchAvailability } from "@/types/booking";

afterEach(cleanup);

const cell: Cell = {
    pitchId: "p1", cellStart: "2099-01-01T10:00:00.000Z", start: "10:00", end: "11:00",
    status: "AVAILABLE", price: 1500, originalPrice: 1500, hasDiscount: false, tier: "Peak",
};
const pitch = (facilities?: string[]): PitchAvailability => ({
    id: "p1", name: "Pitch A", sport: "Football", format: "5 vs 5", maxConsecutiveSlots: 2, facilities, cells: [cell],
});
const table = (p: PitchAvailability) =>
    render(<SlotTable pitches={[p]} selectedPitchId={null} selected={[]} onToggle={vi.fn()} />);

describe("booking page facilities", () => {
    it("lists the field's facilities above its slots", () => {
        table(pitch(["Floodlights", "Parking", "Cricket Bats"]));
        const list = screen.getByRole("list", { name: "Facilities" });
        expect(within(list).getAllByRole("listitem").map((l) => l.textContent?.trim())).toEqual(["Floodlights", "Parking", "Cricket Bats"]);
    });

    it("shows nothing when the field has no facilities (or an older response lacks them)", () => {
        table(pitch([]));
        expect(screen.queryByRole("list", { name: "Facilities" })).toBeNull();
        cleanup();
        table(pitch(undefined));
        expect(screen.queryByRole("list", { name: "Facilities" })).toBeNull();
    });

    it("the booking summary names the selected field's facilities", () => {
        const info = { pitchName: "Pitch A", sport: "Football", date: "2099-01-01", start: "10:00", end: "11:00", slotCount: 1, minutes: 60 };
        render(<SummaryCard info={{ ...info, facilities: ["Floodlights", "Parking"] }} amounts={null} loading={false} advancePercent={30} />);
        expect(screen.getByText("Facilities").nextElementSibling?.textContent).toBe("Floodlights, Parking");
        cleanup();
        render(<SummaryCard info={info} amounts={null} loading={false} advancePercent={30} />);
        expect(screen.queryByText("Facilities")).toBeNull();
    });
});

describe("receipt facilities", () => {
    const base = {
        code: "KT-ABC234", branchAddress: "Shabgram", customerName: "A", pitchName: "Field", sport: "Football",
        date: "2026-11-18", start: "18:00", end: "19:30", subtotal: 2000, total: 2000, vatAmount: 0, vatRatePercent: null,
        discountAmount: 0, additionalChargeAmount: 0, payments: [], vatRegistrationNo: "",
    };
    const html = (extra: object) => receiptHtml({ ...base, ...extra } as unknown as Parameters<typeof receiptHtml>[0]);

    it("prints a Facilities row, HTML-escaped", () => {
        const out = html({ pitchFacilities: ["Floodlights", "Parking", "<b>x</b>"] });
        expect(out).toContain("<td>Facilities</td>");
        expect(out).toContain("Floodlights, Parking, &lt;b&gt;x&lt;/b&gt;");
        expect(out).not.toContain("<b>x</b>");
    });

    it("omits the row when there are none", () => {
        expect(html({ pitchFacilities: [] })).not.toContain("Facilities");
        expect(html({})).not.toContain("Facilities");
    });
});
