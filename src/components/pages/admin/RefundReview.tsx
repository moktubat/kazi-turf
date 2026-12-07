// Super-Admin refund review, embedded in the booking drawer below the payments list.
// Shows the OWNER-APPROVED policy calculation (why a refund is 100%, 50% or 0%), the
// approve/reject decision, manual completion and the optional bKash Refund API action —
// all against the audit records the backend froze when the review was opened. Nothing
// here moves money by itself: a manual refund is only recorded after it was paid by
// hand, and a bKash API refund runs only on an explicit button press by a Super Admin.
"use client";
import { useCallback, useEffect, useState } from "react";
import { BadgeCheck, CircleAlert, Clock3, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input, Textarea } from "@/components/ui/Field";
import { ApiError, api } from "@/lib/api";
import { formatBDT } from "@/lib/format";
import { formatDateTime } from "@/lib/formatAdmin";
import type { RefundRecord } from "@/types/ops";

export const statusTone = {
    PENDING: "held",
    APPROVED: "info",
    REJECTED: "booked",
    PROCESSING: "info",
    COMPLETED: "success",
    FAILED: "booked",
} as const;

export const statusLabel = {
    PENDING: "Review pending",
    APPROVED: "Approved — not paid yet",
    REJECTED: "Rejected",
    PROCESSING: "bKash refund in progress",
    COMPLETED: "Refund completed",
    FAILED: "bKash refund failed",
} as const;

/** "Due in 47.5 h" / "126 h ago" — the number the tier decision hinges on. */
function hoursLabel(hours: number): string {
    const rounded = Math.round(hours * 10) / 10;
    if (rounded >= 0) return `${rounded} h before the slot`;
    return `${Math.abs(rounded)} h after the slot started`;
}

function Line({ label, value }: { label: string; value: React.ReactNode }) {
    return (
        <div className="flex items-baseline justify-between gap-4">
            <dt className="shrink-0 text-evergreen/80">{label}</dt>
            <dd className="min-w-0 break-words text-right font-semibold">{value}</dd>
        </div>
    );
}

/** One refund record: facts, calculation, decision, execution and audit trail. */
function RefundCard({
    r,
    busy,
    onAction,
}: {
    r: RefundRecord;
    busy: boolean;
    onAction: (body: Record<string, unknown>, path: "decision" | "execute") => void;
}) {
    const [approving, setApproving] = useState(false);
    const [amount, setAmount] = useState(r.calculatedAmount != null ? String(r.calculatedAmount) : "");
    const [rule, setRule] = useState(r.calculation?.rule ?? "");
    const [note, setNote] = useState("");
    const [reference, setReference] = useState("");
    const [reason, setReason] = useState("");
    const [err, setErr] = useState<string | null>(null);

    const calc = r.calculation ?? null;

    function decide(decision: "APPROVED" | "REJECTED") {
        setErr(null);
        if (decision === "APPROVED") {
            const n = Number(amount);
            if (!Number.isFinite(n) || n < 0) return setErr("Enter the refund amount (0 only when the policy says ৳0).");
            if (!rule.trim()) return setErr("Record the rule that produced this amount.");
            onAction(
                { recordId: r.id, decision, approvedAmount: n, appliedRule: rule.trim(), ...(note.trim() ? { note: note.trim() } : {}) },
                "decision"
            );
        } else {
            if (!note.trim()) return setErr("A rejection needs a reason for the audit trail.");
            onAction({ recordId: r.id, decision, note: note.trim() }, "decision");
        }
    }

    function execute(action: "MANUAL" | "BKASH_API" | "BKASH_STATUS") {
        setErr(null);
        if (action === "MANUAL" && reference.trim().length < 3) return setErr("Enter the receipt or reference of the refund you paid.");
        if (action === "BKASH_API" && reason.trim().length < 3) return setErr("bKash requires a short refund reason.");
        onAction(
            { action, recordId: r.id, ...(action === "MANUAL" ? { reference: reference.trim() } : {}), ...(action === "BKASH_API" ? { reason: reason.trim() } : {}), ...(note.trim() && action !== "BKASH_STATUS" ? { note: note.trim() } : {}) },
            "execute"
        );
    }

    return (
        <li className="space-y-3 rounded-xl border border-evergreen/10 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <Badge tone={statusTone[r.status]}>{statusLabel[r.status]}</Badge>
                <p className="text-xs text-evergreen/70">Opened {r.createdAt ? formatDateTime(r.createdAt) : "—"}</p>
            </div>

            <dl className="space-y-1 text-sm">
                <Line label="Money actually received" value={formatBDT(r.collectedAmount ?? 0)} />
                <Line label="Requested" value={r.requestedAt ? formatDateTime(r.requestedAt) : "—"} />
                <Line label="Slots" value={r.slotTimes?.length ? `${r.slotTimes.length} slot${r.slotTimes.length > 1 ? "s" : ""}` : "—"} />
            </dl>

            {calc ? (
                // The owner-approved policy, shown so any admin can see WHY 100/50/0%.
                <div className="space-y-1 rounded-xl bg-mint p-3 text-sm">
                    <p className="flex items-center gap-2 font-bold">
                        <BadgeCheck size={16} aria-hidden className="shrink-0 text-teal" />
                        {calc.percent === 0 ? "No refund due" : `${calc.percent}% refund — ${formatBDT(calc.amount)}`}
                    </p>
                    <p>{calc.rule}</p>
                    {calc.hoursBeforeSlot != null && (
                        <p className="flex items-center gap-1.5 text-xs text-evergreen/80">
                            <Clock3 size={14} aria-hidden /> {hoursLabel(calc.hoursBeforeSlot)} · base {formatBDT(calc.base)}
                        </p>
                    )}
                </div>
            ) : (
                <p className="rounded-xl bg-held-soft p-3 text-sm text-held">
                    The policy could not calculate this automatically (missing slot or request time). Review the facts and enter the eligible amount yourself.
                </p>
            )}

            {r.decision !== "PENDING" && (
                <dl className="space-y-1 text-sm">
                    <Line label="Decision" value={`${r.decision}${r.approvedAmount != null ? ` · ${formatBDT(r.approvedAmount)}` : ""}`} />
                    {r.appliedRule && <Line label="Rule applied" value={r.appliedRule} />}
                    {r.decidedAt && <Line label="Decided" value={formatDateTime(r.decidedAt)} />}
                    {r.decisionNote && <Line label="Note" value={r.decisionNote} />}
                </dl>
            )}

            {r.status === "FAILED" && (
                <p role="alert" className="flex items-start gap-2 rounded-xl bg-booked-soft p-3 text-sm font-medium text-booked">
                    <CircleAlert size={16} aria-hidden className="mt-0.5 shrink-0" /> {r.lastError ?? "bKash refused the refund."}
                </p>
            )}
            {r.status === "COMPLETED" && (
                <dl className="space-y-1 text-sm">
                    <Line label="Paid via" value={r.method === "BKASH_API" ? "bKash Refund API" : r.method === "MANUAL" ? "Manual" : "—"} />
                    <Line label="Reference" value={<span className="font-mono text-xs">{r.reference ?? "—"}</span>} />
                    {r.refundedAt && <Line label="Refunded at" value={formatDateTime(r.refundedAt)} />}
                </dl>
            )}

            {err && (
                <p role="alert" className="rounded-xl bg-booked-soft p-2 text-sm font-medium text-booked">
                    {err}
                </p>
            )}

            {r.decision === "PENDING" &&
                (approving ? (
                    <div className="space-y-3">
                        <Input
                            label="Refund amount (৳)"
                            inputMode="decimal"
                            value={amount}
                            onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))}
                            hint={calc && calc.percent === 0 ? "The policy says ৳0 — approving settles the booking with nothing owed." : "Pre-filled from the policy. Change it only with a reason."}
                        />
                        <Input label="Rule applied" value={rule} onChange={(e) => setRule(e.target.value)} maxLength={300} />
                        <Textarea label="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
                        <div className="flex flex-wrap gap-2">
                            <Button disabled={busy} onClick={() => decide("APPROVED")}>
                                Approve refund
                            </Button>
                            <Button variant="ghost" disabled={busy} onClick={() => setApproving(false)}>
                                Back
                            </Button>
                        </div>
                    </div>
                ) : (
                    <div className="space-y-3">
                        <Textarea
                            label="Rejection reason (required to reject)"
                            value={note}
                            onChange={(e) => setNote(e.target.value)}
                            maxLength={300}
                            hint="Only needed when rejecting."
                        />
                        <div className="flex flex-wrap gap-2">
                            <Button disabled={busy} onClick={() => setApproving(true)}>
                                Approve…
                            </Button>
                            <Button variant="outline" className="text-booked" disabled={busy} onClick={() => decide("REJECTED")}>
                                Reject
                            </Button>
                        </div>
                    </div>
                ))}

            {r.status === "APPROVED" && (
                <div className="space-y-3">
                    <Input label="Manual reference (cash / bank / merchant panel)" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} hint="Fill in only after the money has actually been returned." />
                    <Textarea label="bKash refund reason (required for the API)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} hint="The API path is optional and only for approved refunds." />
                    <Textarea label="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
                    <div className="flex flex-wrap gap-2">
                        <Button disabled={busy} onClick={() => execute("MANUAL")}>
                            Record manual refund
                        </Button>
                        <Button variant="outline" disabled={busy} onClick={() => execute("BKASH_API")}>
                            Refund via bKash API
                        </Button>
                    </div>
                </div>
            )}

            {r.status === "PROCESSING" && (
                <div className="space-y-2">
                    <p className="text-sm text-held">
                        bKash did not give a final answer (or it is still processing). Check the status — never trigger the refund again before it answers.
                    </p>
                    <Button variant="outline" disabled={busy} onClick={() => execute("BKASH_STATUS")}>
                        <RefreshCw size={16} aria-hidden /> Check refund status
                    </Button>
                </div>
            )}

            {r.status === "FAILED" && (
                <div className="space-y-2">
                    <Button variant="outline" disabled={busy} onClick={() => execute("BKASH_API")}>
                        Try bKash Refund API again
                    </Button>
                </div>
            )}
        </li>
    );
}

export function RefundReview({
    code,
    paymentStatus,
    onChanged,
}: {
    code: string;
    paymentStatus: string;
    onChanged: () => void;
}) {
    const [state, setState] = useState<
        | { kind: "loading" }
        | { kind: "error"; message: string }
        | { kind: "ready"; refunds: RefundRecord[] }
    >({ kind: "loading" });
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    // Pure fetcher (no setState inside), so the mount effect follows the same pattern the
    // booking panel uses: state is set in the promise callbacks, aborting on unmount.
    const fetchRefunds = useCallback(
        async (signal?: AbortSignal): Promise<RefundRecord[]> => {
            const res = await api<{ refunds: RefundRecord[] }>(`/api/admin/bookings/${encodeURIComponent(code)}/refund-review`, { signal });
            return res.refunds;
        },
        [code]
    );

    const load = useCallback(async () => {
        try {
            setState({ kind: "ready", refunds: await fetchRefunds() });
        } catch (e) {
            if (e instanceof DOMException && e.name === "AbortError") return;
            setState({ kind: "error", message: e instanceof ApiError ? e.message : "Could not load the refund review." });
        }
    }, [fetchRefunds]);

    useEffect(() => {
        const ctrl = new AbortController();
        fetchRefunds(ctrl.signal).then(
            (refunds) => setState({ kind: "ready", refunds }),
            (e) => setState({ kind: "error", message: e instanceof ApiError ? e.message : "Could not load the refund review." })
        );
        return () => ctrl.abort();
    }, [fetchRefunds]);

    async function call(path: "decision" | "execute", body: Record<string, unknown>, method: "POST" | "GET" = "POST") {
        setBusy(true);
        setError(null);
        setNotice(null);
        try {
            await api(`/api/admin/bookings/${encodeURIComponent(code)}/refund-review${path === "decision" ? "/decision" : "/execute"}`, {
                method,
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            setNotice("Refund review updated.");
            await load();
            onChanged();
        } catch (e) {
            setError(e instanceof ApiError ? e.message : "Something went wrong. Please try again.");
        } finally {
            setBusy(false);
        }
    }

    async function openReview() {
        setBusy(true);
        setError(null);
        setNotice(null);
        try {
            await api(`/api/admin/bookings/${encodeURIComponent(code)}/refund-review`, { method: "POST" });
            setNotice("Refund review opened with the policy calculation frozen in.");
            await load();
            onChanged();
        } catch (e) {
            setError(e instanceof ApiError ? e.message : "Could not open the refund review.");
        } finally {
            setBusy(false);
        }
    }

    const relevant = state.kind === "ready" ? state.refunds : [];

    return (
        <section aria-label="Refund review" className="space-y-3">
            <h3 className="text-sm font-bold">Refund review</h3>

            {state.kind === "loading" && <div className="h-24 animate-pulse rounded-xl bg-evergreen/10" role="status" aria-label="Loading refund review" />}
            {state.kind === "error" && (
                <p role="alert" className="rounded-xl bg-booked-soft p-3 text-sm font-medium text-booked">
                    {state.message}
                </p>
            )}

            {state.kind === "ready" && relevant.length === 0 && (
                <div className="space-y-2">
                    <p className="text-sm text-evergreen/80">
                        {paymentStatus === "REFUND_PENDING"
                            ? "Money was received on this booking and it is cancelled. Open a refund review to record the policy calculation and the decision."
                            : "No refund review has been opened for this booking."}
                    </p>
                    <Button variant="outline" disabled={busy} onClick={openReview}>
                        Open refund review
                    </Button>
                </div>
            )}

            {relevant.length > 0 && (
                <ul className="space-y-3">
                    {relevant.map((r) => (
                        <RefundCard key={r.id} r={r} busy={busy} onAction={(body, path) => call(path, body)} />
                    ))}
                </ul>
            )}

            {notice && <p role="status" className="rounded-xl bg-emerald/20 p-3 text-sm font-medium">{notice}</p>}
            {error && (
                <p role="alert" className="rounded-xl bg-booked-soft p-3 text-sm font-medium text-booked">
                    {error}
                </p>
            )}
        </section>
    );
}