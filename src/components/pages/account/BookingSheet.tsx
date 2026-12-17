"use client";
import { useState } from "react";
import Link from "next/link";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { CheckCircle2, Download, MapPin } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Select, Textarea } from "@/components/ui/Field";
import { BookingStatusBadge, PaymentStatusBadge } from "@/components/ui/StatusBadge";
import { cancellationSummary } from "@/data/bookingCopy";
import { ApiError, api } from "@/lib/api";
import { formatBDT, formatDateLong, formatDiscount, formatTime12 } from "@/lib/format";
import { changeRequestSchema, type ChangeRequestInput } from "@/schemas/account";
import type { AccountBookingDto, ChangeRequestInfo } from "@/types/account";

function Line({ label, value, strong }: { label: string; value: React.ReactNode; strong?: boolean }) {
    return (
        <div className={`flex items-baseline justify-between gap-4 ${strong ? "font-bold" : ""}`}>
            <dt className={strong ? "shrink-0" : "shrink-0 text-evergreen/80"}>{label}</dt>
            <dd className="min-w-0 text-right font-semibold [overflow-wrap:anywhere]">{value}</dd>
        </div>
    );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
    return (
        <p className="font-heading text-[11px] font-bold uppercase tracking-[0.14em] text-evergreen/60">
            {children}
        </p>
    );
}

export function BookingSheet({
    b,
    onRequested,
}: {
    b: AccountBookingDto;
    onRequested: (code: string, r: ChangeRequestInfo) => void;
}) {
    const [formOpen, setFormOpen] = useState(false);
    const [formError, setFormError] = useState<string | null>(null);

    const {
        register,
        handleSubmit,
        setError,
        formState: { errors, isSubmitting },
    } = useForm<ChangeRequestInput>({
        resolver: zodResolver(changeRequestSchema),
        defaultValues: { kind: "CANCEL", reason: "" },
    });

    async function onSubmit(v: ChangeRequestInput) {
        setFormError(null);
        try {
            const r = await api<{ changeRequest: ChangeRequestInfo }>(
                `/api/bookings/${encodeURIComponent(b.code)}/change-request`,
                { method: "POST", body: JSON.stringify(v) }
            );
            onRequested(b.code, r.changeRequest);
            setFormOpen(false);
        } catch (e) {
            if (e instanceof ApiError) {
                if (e.fields) for (const [k, m] of Object.entries(e.fields)) setError(k as keyof ChangeRequestInput, { message: m });
                setFormError(e.message);
            } else setFormError("Something went wrong. Please try again.");
        }
    }

    const confirmed = ["CONFIRMED", "CHECKED_IN", "COMPLETED"].includes(b.bookingStatus);

    return (
        <div className="space-y-5">
            {/* Code header */}
            <div className="space-y-3 rounded-2xl border border-evergreen/10 bg-mint/40 p-5 text-center">
                <p className="font-heading text-[11px] font-bold uppercase tracking-[0.18em] text-evergreen/60">
                    Booking code
                </p>
                <p className="select-all font-mono text-2xl font-extrabold tracking-widest sm:text-3xl">{b.code}</p>
                <div className="mx-auto flex w-fit flex-wrap items-center justify-center gap-2">
                    <BookingStatusBadge status={b.bookingStatus} />
                    <PaymentStatusBadge status={b.paymentStatus} paid={b.advancePaid} />
                </div>
            </div>

            {b.bookingStatus === "PENDING_PAYMENT" && b.holdActive && (
                <div className="rounded-xl bg-held-soft p-3 text-sm font-medium text-held">
                    Your slot is held but not paid yet.{" "}
                    <Link
                        href={`/book?booking=${encodeURIComponent(b.code)}`}
                        className="font-bold underline underline-offset-2"
                    >
                        Continue payment
                    </Link>
                </div>
            )}

            {/* Booking details */}
            <div className="space-y-2">
                <SectionLabel>Details</SectionLabel>
                <dl className="space-y-1.5 rounded-xl border border-evergreen/10 bg-surface p-3 text-sm">
                    <Line label="Field" value={`${b.pitchName} · ${b.sport}`} />
                    {b.pitchFacilities.length > 0 && <Line label="Facilities" value={b.pitchFacilities.join(", ")} />}
                    <Line label="Date" value={formatDateLong(b.date)} />
                    <Line label="Time" value={`${formatTime12(b.start)}–${formatTime12(b.end)}`} />
                </dl>
            </div>

            {/* Payment breakdown */}
            <div className="space-y-2">
                <SectionLabel>Payment</SectionLabel>
                <dl className="space-y-1.5 rounded-xl border border-evergreen/10 bg-surface p-3 text-sm">
                    <Line label="Subtotal" value={formatBDT(b.subtotal)} />
                    <Line label="Discount" value={formatDiscount(b.discountAmount)} />
                    {b.additionalChargeAmount > 0 && (
                        <Line
                            label={`Additional charge${b.additionalChargeReason ? ` · ${b.additionalChargeReason}` : ""}`}
                            value={`+${formatBDT(b.additionalChargeAmount)}`}
                        />
                    )}
                    {b.vatRatePercent && b.vatAmount > 0 && (
                        <Line
                            label={
                                b.total === b.subtotal - b.discountAmount + (b.additionalChargeAmount > 0 ? b.additionalChargeAmount : 0)
                                    ? `Includes VAT (${b.vatRatePercent}%)`
                                    : `VAT (${b.vatRatePercent}%)`
                            }
                            value={formatBDT(b.vatAmount)}
                        />
                    )}
                    <Line label="Total" value={formatBDT(b.total)} strong />
                    <Line label="Advance paid" value={formatBDT(b.advancePaid)} />
                    <Line label="Balance due at venue" value={formatBDT(b.balanceDue)} strong />
                    {b.paymentReference && (
                        <Line label="Payment reference" value={<span className="font-mono">{b.paymentReference}</span>} />
                    )}
                </dl>
            </div>

            {confirmed && (
                <p className="rounded-xl bg-mint/40 p-3 text-sm text-evergreen/85">
                    Show your code at the venue. Check-in opens {b.checkInOpensMinutes} minutes before your slot
                    starts and stays open until it ends. Staff may ask for the last digits of your phone number.
                </p>
            )}

            <div className="flex flex-wrap gap-2">
                {b.branchMapUrl && (
                    <Button href={b.branchMapUrl} variant="outline">
                        <MapPin size={18} aria-hidden /> Directions
                    </Button>
                )}
                {b.advancePaid > 0 && (
                    <a
                        href={`/api/bookings/${encodeURIComponent(b.code)}/receipt`}
                        download
                        className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border-2 border-teal px-4 font-heading text-sm font-semibold text-teal transition-colors hover:bg-mint"
                    >
                        <Download size={18} aria-hidden /> Download receipt
                    </a>
                )}
            </div>

            {b.changeRequest ? (
                <p role="status" className="flex items-start gap-2 rounded-xl bg-emerald/20 p-3 text-sm font-medium">
                    <CheckCircle2 size={18} aria-hidden className="mt-0.5 shrink-0 text-teal" />
                    Your {b.changeRequest.kind === "CANCEL" ? "cancellation" : "reschedule"} request was sent. Our team will
                    review it and contact you. Nothing changes until it is confirmed.
                </p>
            ) : b.canRequestChange ? (
                <div className="space-y-3 border-t border-evergreen/10 pt-4">
                    {!formOpen ? (
                        <Button variant="outline" className="w-full" onClick={() => setFormOpen(true)}>
                            Request cancellation / reschedule
                        </Button>
                    ) : (
                        <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-4" aria-label="Change request">
                            {cancellationSummary.map((line) => (
                                <p key={line} className="text-sm text-evergreen/85">{line}</p>
                            ))}
                            <p className="text-sm">
                                <Link href="/legal#refund" target="_blank" className="font-semibold text-teal underline underline-offset-2">
                                    Read the full policy
                                    <span className="sr-only"> (opens in a new tab)</span>
                                </Link>
                            </p>
                            <Select label="What do you need?" error={errors.kind?.message} {...register("kind")}>
                                <option value="CANCEL">Cancel this booking</option>
                                <option value="RESCHEDULE">Reschedule to another time</option>
                            </Select>
                            <Textarea label="Reason" rows={3} error={errors.reason?.message} {...register("reason")} />
                            {formError && (
                                <p role="alert" className="rounded-xl bg-booked-soft p-3 text-sm font-medium text-booked">{formError}</p>
                            )}
                            <div className="flex gap-2">
                                <Button type="submit" disabled={isSubmitting} className="flex-1">
                                    {isSubmitting ? "Sending…" : "Send request"}
                                </Button>
                                <Button variant="ghost" onClick={() => setFormOpen(false)}>
                                    Close
                                </Button>
                            </div>
                        </form>
                    )}
                </div>
            ) : null}
        </div>
    );
}