// @vitest-environment happy-dom
// A field's Format (team size / playing style) is optional: the schema accepts it blank
// and the booking page shows no stray separator or empty line without it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { pitchSchema, pitchUpdateSchema } from "@/schemas/setup";
import { SlotTable } from "@/components/pages/booking/SlotTable";
import type { Cell } from "@/server/availability";
import type { PitchAvailability } from "@/types/booking";

afterEach(cleanup);

const body = {
    branchId: "bogura", name: "Field A", sport: "Football", format: "", dimensions: "", surface: "",
    openTime: "00:00", closeTime: "24:00", slotMinutes: 90, maxConsecutiveSlots: 2, facilities: [], image: "", status: "ACTIVE",
};

describe("pitch schema format", () => {
    it("accepts a blank or whitespace-only format on create and update", () => {
        expect(pitchSchema.safeParse(body).success).toBe(true);
        expect(pitchSchema.safeParse({ ...body, format: "   " }).success).toBe(true);
        expect(pitchUpdateSchema.safeParse({ ...body, id: "p1" }).success).toBe(true);
    });
    it("still limits a given format to 40 characters", () => {
        expect(pitchSchema.safeParse({ ...body, format: "5 vs 5" }).success).toBe(true);
        expect(pitchSchema.safeParse({ ...body, format: "x".repeat(41) }).success).toBe(false);
    });
});

const cell: Cell = {
    pitchId: "p1", cellStart: "2099-01-01T10:00:00.000Z", start: "10:00", end: "11:00",
    status: "AVAILABLE", price: 1500, originalPrice: 1500, hasDiscount: false, tier: "Peak",
};
const pitch = (format: string, max: number): PitchAvailability => ({
    id: "p1", name: "Pitch A", sport: "Football", format, maxConsecutiveSlots: max, cells: [cell],
});
const header = (p: PitchAvailability) => {
    render(<SlotTable pitches={[p]} selectedPitchId={null} selected={[]} onToggle={vi.fn()} />);
    return screen.getByRole("heading", { name: "Pitch A" }).nextElementSibling!.textContent;
};

describe("booking slot header without a format", () => {
    it("has no leading separator", () => {
        expect(header(pitch("", 2))).toBe("up to 2 consecutive slots");
    });
    it("is empty when there is neither format nor a slot limit", () => {
        expect(header(pitch("", 1))).toBe("");
    });
    it("keeps both parts when a format is set", () => {
        expect(header(pitch("5 vs 5", 2))).toBe("5 vs 5 · up to 2 consecutive slots");
    });
});
