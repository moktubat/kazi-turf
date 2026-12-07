// @vitest-environment happy-dom
// BookingsView (2026-11-17): arriving through another link while mounted adopts the new
// `initial` filters; local edits survive re-renders that keep the same `initial`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { BookingListFilters } from "@/lib/bookingFilters";
import type { AdminBookingDto } from "@/types/admin";

const apiMock = vi.fn();
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), api: (...a: unknown[]) => apiMock(...a) }));

const { BookingsView } = await import("@/components/pages/admin/BookingsView");

const defaults: BookingListFilters = { from: "2026-11-11", to: "2026-12-18", bookingStatus: "", paymentStatus: "", requestOnly: false };
const view = (initial: BookingListFilters) => <BookingsView role="STAFF" initial={initial} defaults={defaults} />;
const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
const lastUrl = () => String(apiMock.mock.calls.at(-1)?.[0] ?? "");

beforeEach(() => {
    apiMock.mockReset();
    apiMock.mockResolvedValue({ bookings: [], next: null });
});
afterEach(cleanup);

describe("BookingsView filters from the URL", () => {
    it("starts from `initial`", async () => {
        render(view({ ...defaults, paymentStatus: "PARTIALLY_PAID" }));
        expect(value("From")).toBe("2026-11-11");
        expect(value("Payment status")).toBe("PARTIALLY_PAID");
        await waitFor(() => expect(lastUrl()).toContain("paymentStatus=PARTIALLY_PAID"));
    });

    it("adopts a new `initial` while mounted and clears search / source", async () => {
        const { rerender } = render(view(defaults));
        fireEvent.change(screen.getByLabelText("Search"), { target: { value: "Karim" } });
        expect(value("Search")).toBe("Karim");

        const linked = { from: "2026-11-01", to: "2026-11-30", bookingStatus: "" as const, paymentStatus: "PARTIALLY_PAID" as const, requestOnly: true };
        rerender(view(linked));
        expect(value("From")).toBe("2026-11-01");
        expect(value("To")).toBe("2026-11-30");
        expect(value("Payment status")).toBe("PARTIALLY_PAID");
        expect(value("Search")).toBe("");
        await waitFor(() => expect(lastUrl()).toContain("request=open"));
        expect(lastUrl()).toContain("from=2026-11-01");
    });

    it("local edits win while `initial` stays the same (even as a new object)", () => {
        const { rerender } = render(view(defaults));
        fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-10-01" } });
        rerender(view({ ...defaults }));
        expect(value("From")).toBe("2026-10-01");
    });
});

describe("Payment Reference column", () => {
    const row = (code: string, source: "online" | "counter", payments: AdminBookingDto["payments"]) =>
        ({
            code, source, payments, customerName: "Rahim", phone: "01711112222", pitchName: "Pitch B", sport: "Football",
            date: "2026-11-25", start: "19:30", end: "21:00", bookingStatus: "CONFIRMED", paymentStatus: "PARTIALLY_PAID",
            advancePaid: 500, total: 1600, balanceDue: 1100, changeRequest: null,
        }) as unknown as AdminBookingDto;
    const p = (over: Partial<AdminBookingDto["payments"][number]>): AdminBookingDto["payments"][number] => ({
        id: "p", provider: "BKASH", kind: "ADVANCE", amount: 500, status: "SUCCESS", reference: null, providerPaymentId: null,
        createdAt: "2026-11-20T10:00:00.000Z", verifiedAt: "2026-11-20T10:01:00.000Z", at: "2026-11-20T10:01:00.000Z", ...over,
    });

    it("shows the verified bKash trxID with a copy action, and — otherwise", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
        apiMock.mockResolvedValue({
            bookings: [
                row("KT-ONLINE1", "online", [p({ id: "a", reference: "BKTRX1234567890LONG", providerPaymentId: "TR00PAYMENTID" })]),
                // Counter booking: a cash payment, never a bKash ID.
                row("KT-COUNTR1", "counter", [p({ id: "b", provider: "CASH", reference: null })]),
                // Failed bKash attempt: its paymentID must not be shown as a transaction ID.
                row("KT-FAILED1", "online", [p({ id: "c", status: "FAILED", providerPaymentId: "TR00FAILED", verifiedAt: null })]),
            ],
            total: 3, page: 1, pages: 1,
        });
        render(view(defaults));
        const table = await screen.findByRole("table");
        expect(within(table).getByRole("columnheader", { name: "Payment Reference" })).toBeTruthy();

        const rows = within(table).getAllByRole("row").slice(1);
        expect(within(rows[0]).getByTitle("BKTRX1234567890LONG").className).toContain("truncate");
        expect(rows[0].textContent).not.toContain("TR00PAYMENTID");
        expect(rows[1].textContent).toContain("—");
        expect(rows[2].textContent).toContain("—");
        expect(rows[2].textContent).not.toContain("TR00FAILED");

        fireEvent.click(within(rows[0]).getByRole("button", { name: "Copy bKash transaction ID BKTRX1234567890LONG" }));
        await waitFor(() => expect(writeText).toHaveBeenCalledWith("BKTRX1234567890LONG"));
        expect(screen.queryByRole("dialog")).toBeNull(); // copying does not open the booking drawer
    });
});
