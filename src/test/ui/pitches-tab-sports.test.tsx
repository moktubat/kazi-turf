// @vitest-environment happy-dom
// Regression: the Add-field Sport dropdown must list the sports saved in the
// admin Venue tab (live data), not the static Football/Badminton seed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/pages/admin/setup/ImageUpload", () => ({ ImageUpload: () => null }));

import { PitchesTab } from "@/components/pages/admin/setup/PitchesTab";

afterEach(cleanup);

function openAddField(props: { venueSports?: string[]; venueId?: string }) {
    render(<PitchesTab pitches={[]} slotMinutes={90} {...props} />);
    fireEvent.click(screen.getAllByRole("button", { name: /add field/i })[0]);
    const form = screen.getByRole("form", { name: "Add field" });
    return within(form).getByLabelText("Sport") as HTMLSelectElement;
}

const options = (s: HTMLSelectElement) => Array.from(s.options).map((o) => o.value);

describe("PitchesTab Add field sport options", () => {
    it("lists a newly added venue sport alongside the originals", () => {
        const select = openAddField({ venueSports: ["Football", "Badminton", "Cricket"] });
        expect(options(select)).toEqual(["Football", "Badminton", "Cricket"]);
    });

    it("defaults to the first live sport and reflects removals", () => {
        const select = openAddField({ venueSports: ["Cricket"] });
        expect(options(select)).toEqual(["Cricket"]);
        expect(select.value).toBe("Cricket");
    });

    it("shows the empty hint when the venue has no sports", () => {
        const select = openAddField({ venueSports: [] });
        expect(options(select)).toEqual([""]);
        expect(screen.getByText("Add sports in the Venue tab first.")).toBeTruthy();
    });
});
