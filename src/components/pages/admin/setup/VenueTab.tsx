"use client";
import { useState } from "react";
import { Card } from "@/components/ui/Card";
import { Input, Select } from "@/components/ui/Field";
import { branchUpdateSchema } from "@/schemas/setup";
import type { Branch } from "@/types";
import { FormActions } from "./ui";
import { useSave } from "./useSave";
import { Button } from "@/components/ui/Button";
import { Plus, Trash2, ChevronUp, ChevronDown, AlertTriangle, CheckCircle2 } from "lucide-react";
import { ImageUpload } from "./ImageUpload";
import { useRouter } from "next/navigation";
import { SideSheet } from "@/components/ui/SideSheet";
import { api, ApiError } from "@/lib/api";
import {
    DAY_WINDOW_LABEL,
    NIGHT_WINDOW_LABEL,
    isValidAdvanceFixed,
    isValidAdvancePercent,
    type AdvanceType,
    type SportAdvance,
} from "@/lib/advance";
import type { SportConfig as SavedSportConfig } from "@/types";

interface SportConfig {
    id: string;
    name: string;
    image: string;
    active: boolean;
    // Kept as typed text so a half-typed number is not lost; checked on save.
    advancePercent: string;
    nightAdvancePercent: string;
    // Percentage or fixed taka amount, per period.
    advanceType: AdvanceType;
    advanceFixedAmount: string;
    nightAdvanceType: AdvanceType;
    nightAdvanceFixedAmount: string;
}

const ADVANCE_ERROR = "Enter a whole number from 0 to 100";
const FIXED_ERROR = "Enter a whole taka amount, 0 or more";
const advanceNum = (s: string) => (s.trim() === "" ? NaN : Number(s));

/** The saved mode for one period: FIXED only when a valid amount is saved with it. */
function savedType(type: AdvanceType | undefined, amount: number | undefined): AdvanceType {
    return type === "FIXED" && isValidAdvanceFixed(amount) ? "FIXED" : "PERCENT";
}

function advanceFormFields(sc: SavedSportConfig) {
    return {
        advanceType: savedType(sc.advanceType, sc.advanceFixedAmount),
        advanceFixedAmount: isValidAdvanceFixed(sc.advanceFixedAmount) ? String(sc.advanceFixedAmount) : "",
        nightAdvanceType: savedType(sc.nightAdvanceType, sc.nightAdvanceFixedAmount),
        nightAdvanceFixedAmount: isValidAdvanceFixed(sc.nightAdvanceFixedAmount) ? String(sc.nightAdvanceFixedAmount) : "",
    };
}

interface FormState {
    name: string;
    address: string;
    phone: string;
    whatsapp: string;
    mapUrl: string;
    hours: string;
    status: Branch["status"];
    sports: string[];
    sportConfigs: SportConfig[];
}

function slugify(name: string): string {
    return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function VenueTab({ venue, defaultAdvance }: { venue: Branch; defaultAdvance: SportAdvance }) {
    return (
        <div className="space-y-4">
            <div>
                <h2 className="text-xl font-bold">Venue</h2>
                <p className="mt-1 text-sm text-evergreen/80">
                    Contact information, address and operating status for the venue.
                </p>
            </div>
            <VenueForm venue={venue} defaultAdvance={defaultAdvance} />
        </div>
    );
}

function buildVenueFormState(venue: Branch, defaultAdvance: SportAdvance): FormState {
    return {
        name: venue.name,
        address: venue.address,
        phone: venue.phone,
        whatsapp: venue.whatsapp,
        mapUrl: venue.mapUrl,
        hours: "24 hours",
        status: venue.status,
        sports: venue.sports,
        sportConfigs: (venue.sportConfigs ?? []).map(sc => ({
            id: sc.id || slugify(sc.name),
            name: sc.name,
            image: sc.image || "",
            active: sc.active ?? true,
            advancePercent: String(sc.advancePercent ?? defaultAdvance.advancePercent),
            nightAdvancePercent: String(sc.nightAdvancePercent ?? defaultAdvance.nightAdvancePercent),
            ...advanceFormFields(sc),
        })),
    };
}

function VenueForm({ venue, defaultAdvance }: { venue: Branch; defaultAdvance: SportAdvance }) {
    const router = useRouter();
    const [f, setF] = useState<FormState>(() => buildVenueFormState(venue, defaultAdvance));
    const [prevVenue, setPrevVenue] = useState(venue);
    if (venue !== prevVenue) {
        setPrevVenue(venue);
        setF(buildVenueFormState(venue, defaultAdvance));
    }
    // Advance boxes checked before saving (a blank box is an error, never a silent default).
    const [advErrors, setAdvErrors] = useState<Record<string, string>>({});

    // Sport-delete confirmation modal state.
    const [deletingSport, setDeletingSport] = useState<SportConfig | null>(null);
    const [confirmText, setConfirmText] = useState("");
    const [deleteBusy, setDeleteBusy] = useState(false);
    const [deleteError, setDeleteError] = useState<string | null>(null);

    const { busy, error, fields, save } = useSave();
    const [saved, setSaved] = useState(false);
    const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((s) => ({ ...s, [k]: v }));

    function updateSport(i: number, patch: Partial<SportConfig>) {
        setF((s) => ({
            ...s,
            sportConfigs: s.sportConfigs.map((sc, idx) => {
                if (idx !== i) return sc;
                const updated = { ...sc, ...patch };
                // Auto-sync slug from name if slug is empty or was auto-generated
                if (patch.name !== undefined) {
                    if (!sc.id || sc.id === slugify(sc.name)) {
                        updated.id = slugify(patch.name);
                    }
                }
                return updated;
            }),
        }));
    }

    function addSport() {
        setF((s) => ({
            ...s,
            sportConfigs: [
                ...s.sportConfigs,
                {
                    id: "",
                    name: "",
                    image: "",
                    active: true,
                    advancePercent: String(defaultAdvance.advancePercent),
                    nightAdvancePercent: String(defaultAdvance.nightAdvancePercent),
                    advanceType: "PERCENT",
                    advanceFixedAmount: "",
                    nightAdvanceType: "PERCENT",
                    nightAdvanceFixedAmount: "",
                },
            ],
        }));
    }

    /**
     * If the sport is already saved on the server (exists in `venue.sportConfigs`),
     * open the cascade-delete confirmation modal. If it was only just added in this
     * form session (not yet persisted), just drop it from local state — there's
     * nothing on the server to delete.
     */
    function removeSport(i: number) {
        const sport = f.sportConfigs[i];
        const savedOnServer = (venue.sportConfigs ?? []).some((sc) => sc.id === sport.id);
        if (savedOnServer && sport.name.trim()) {
            setConfirmText("");
            setDeleteError(null);
            setDeletingSport(sport);
        } else {
            setF((s) => ({
                ...s,
                sportConfigs: s.sportConfigs.filter((_, idx) => idx !== i),
            }));
        }
    }

    /** Required confirmation text — e.g. football_delete, cricket_delete. */
    const requiredConfirmText = deletingSport
        ? `${deletingSport.id}_delete`
        : "";

    async function confirmDeleteSport() {
        if (!deletingSport) return;
        if (confirmText.trim().toLowerCase() !== requiredConfirmText) {
            setDeleteError(`Type exactly: ${requiredConfirmText}`);
            return;
        }
        setDeleteBusy(true);
        setDeleteError(null);
        try {
            await api(
                `/admin/setup/branches/sports/${encodeURIComponent(deletingSport.id)}`,
                { method: "DELETE" }
            );
            // Remove from local form state.
            setF((s) => ({
                ...s,
                sportConfigs: s.sportConfigs.filter((sc) => sc.id !== deletingSport.id),
                sports: s.sports.filter((name) => name !== deletingSport.name),
            }));
            setDeletingSport(null);
            // Pull authoritative server data.
            router.refresh();
        } catch (e) {
            setDeleteError(
                e instanceof ApiError ? e.message : "Could not delete sport. Please try again."
            );
        } finally {
            setDeleteBusy(false);
        }
    }

    /** Reorder a sport up or down. Array order = display order on the homepage. */
    function moveSport(i: number, dir: -1 | 1) {
        setF((s) => {
            const next = [...s.sportConfigs];
            const j = i + dir;
            if (j < 0 || j >= next.length) return s; // can't move past the edges
            [next[i], next[j]] = [next[j], next[i]];
            return { ...s, sportConfigs: next };
        });
    }

    function submit(e: React.FormEvent) {
        e.preventDefault();
        setSaved(false);

        const sports = f.sportConfigs
            .filter((sc) => sc.name.trim().length > 0)
            .map((sc) => sc.name);

        const named = f.sportConfigs.filter((sc) => sc.name.trim().length > 0);

        // Each sport's own advance per period: a whole 0–100 percentage, or a whole taka
        // amount (0 or more) in fixed mode. Only the box for the selected mode is checked.
        // Errors are keyed like the schema's so they show under the right box.
        const nextAdvErrors: Record<string, string> = {};
        named.forEach((sc) => {
            const i = f.sportConfigs.indexOf(sc);
            if (sc.advanceType === "FIXED") {
                if (!isValidAdvanceFixed(advanceNum(sc.advanceFixedAmount))) nextAdvErrors[`sportConfigs.${i}.advanceFixedAmount`] = FIXED_ERROR;
            } else if (!isValidAdvancePercent(advanceNum(sc.advancePercent))) {
                nextAdvErrors[`sportConfigs.${i}.advancePercent`] = ADVANCE_ERROR;
            }
            if (sc.nightAdvanceType === "FIXED") {
                if (!isValidAdvanceFixed(advanceNum(sc.nightAdvanceFixedAmount))) nextAdvErrors[`sportConfigs.${i}.nightAdvanceFixedAmount`] = FIXED_ERROR;
            } else if (!isValidAdvancePercent(advanceNum(sc.nightAdvancePercent))) {
                nextAdvErrors[`sportConfigs.${i}.nightAdvancePercent`] = ADVANCE_ERROR;
            }
        });
        setAdvErrors(nextAdvErrors);
        if (Object.keys(nextAdvErrors).length > 0) return;

        // A percentage box left invalid while its period is in fixed mode keeps the
        // saved percentage (it is not sent), so switching back later restores it.
        const sportConfigs = named.map((sc) => {
            const {
                advancePercent, nightAdvancePercent,
                advanceFixedAmount, nightAdvanceFixedAmount,
                ...rest
            } = sc;
            const dayPct = advanceNum(advancePercent);
            const nightPct = advanceNum(nightAdvancePercent);
            const dayFixed = advanceNum(advanceFixedAmount);
            const nightFixed = advanceNum(nightAdvanceFixedAmount);
            return {
                ...rest,
                id: sc.id || slugify(sc.name),
                ...(isValidAdvancePercent(dayPct) ? { advancePercent: dayPct } : {}),
                ...(isValidAdvancePercent(nightPct) ? { nightAdvancePercent: nightPct } : {}),
                ...(sc.advanceType === "FIXED" ? { advanceFixedAmount: dayFixed } : {}),
                ...(sc.nightAdvanceType === "FIXED" ? { nightAdvanceFixedAmount: nightFixed } : {}),
            };
        });

        // Sports this save actually changed (or added), diffed against the venue
        // snapshot this form was loaded with. The server applies only these and
        // keeps the current values for every other sport — so when several admins
        // save in parallel, replacing one sport's background never reverts a
        // colleague's just-saved image.
        const serverById = new Map(
            (venue.sportConfigs ?? []).map((sc) => [sc.id || slugify(sc.name), sc] as const)
        );
        const touchedSportIds = sportConfigs
            .filter((sc) => {
                const sv = serverById.get(sc.id);
                if (!sv) return true; // newly added sport
                return (
                    sv.name !== sc.name ||
                    (sv.image || "") !== sc.image ||
                    (sv.active ?? true) !== sc.active ||
                    (sc.advancePercent !== undefined && sv.advancePercent !== sc.advancePercent) ||
                    (sc.nightAdvancePercent !== undefined && sv.nightAdvancePercent !== sc.nightAdvancePercent) ||
                    savedType(sv.advanceType, sv.advanceFixedAmount) !== sc.advanceType ||
                    savedType(sv.nightAdvanceType, sv.nightAdvanceFixedAmount) !== sc.nightAdvanceType ||
                    (sc.advanceFixedAmount !== undefined && sv.advanceFixedAmount !== sc.advanceFixedAmount) ||
                    (sc.nightAdvanceFixedAmount !== undefined && sv.nightAdvanceFixedAmount !== sc.nightAdvanceFixedAmount)
                );
            })
            .map((sc) => sc.id);

        save(
            branchUpdateSchema,
            { ...f, sports, sportConfigs, touchedSportIds, id: venue.id },
            "/admin/setup/branches",
            "PATCH",
            () => setSaved(true)
        );
    }

    return (
        <Card>
            <form onSubmit={submit} noValidate className="space-y-4" aria-label="Edit venue details">
                <Input label="Venue name" value={f.name} error={fields.name} onChange={(e) => set("name", e.target.value)} />
                <Input label="Address" value={f.address} error={fields.address} onChange={(e) => set("address", e.target.value)} />
                <Input label="Phone" type="tel" value={f.phone} error={fields.phone} onChange={(e) => set("phone", e.target.value)} />
                <Input
                    label="WhatsApp number"
                    type="tel"
                    value={f.whatsapp}
                    hint="Official number only, e.g. 8801XXXXXXXXX."
                    error={fields.whatsapp}
                    onChange={(e) => set("whatsapp", e.target.value)}
                />
                <Input
                    label="Map link"
                    type="url"
                    placeholder="https://maps.google.com/…"
                    value={f.mapUrl}
                    error={fields.mapUrl}
                    onChange={(e) => set("mapUrl", e.target.value)}
                />
                <Select
                    label="Operating status"
                    value={f.status}
                    hint="Disabled blocks new bookings but keeps existing bookings visible."
                    error={fields.status}
                    onChange={(e) => set("status", e.target.value as Branch["status"])}
                >
                    <option value="ACTIVE">Active (taking bookings)</option>
                    <option value="DISABLED">Disabled</option>
                </Select>

                {/* ─── Sports section — grid layout, sportConfigs is source of truth ─── */}
                <div className="space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                            <p className="text-sm font-semibold">
                                Sports offered
                                <span className="ml-2 text-xs font-normal text-evergreen/60">
                                    ({f.sportConfigs.filter(s => s.name.trim()).length} sports)
                                </span>
                            </p>
                            <p className="text-xs text-evergreen/70">
                                Each sport gets a hero background shown on the homepage and its own advance payment. Add or remove sports here.
                            </p>
                        </div>
                        <Button type="button" variant="outline" onClick={addSport}>
                            <Plus size={16} aria-hidden /> Add sport
                        </Button>
                    </div>

                    {f.sportConfigs.length === 0 && (
                        <p className="rounded-xl bg-held-soft p-3 text-sm font-medium text-held">
                            No sports yet. Click &quot;Add sport&quot; to create one.
                        </p>
                    )}

                    {/* Grid of sport cards */}
                    <div className="grid gap-4 sm:grid-cols-2">
                        {f.sportConfigs.map((s, i) => (
                            <div
                                key={i}
                                className={`relative space-y-3 rounded-2xl border-2 p-4 transition-colors ${s.active
                                    ? "border-evergreen/10 bg-surface"
                                    : "border-evergreen/5 bg-evergreen/5 opacity-75"
                                    }`}
                            >
                                {/* Card header: name + active toggle + delete */}
                                <div className="flex items-start gap-2">
                                    {/* className on Input styles the <input>, so the wrapper is what grows. */}
                                    <div className="min-w-0 flex-1">
                                        <Input
                                            label="Sport name"
                                            value={s.name}
                                            placeholder="e.g. Football"
                                            error={fields[`sportConfigs.${i}.name`]}
                                            onChange={(e) => updateSport(i, { name: e.target.value })}
                                        />
                                    </div>
                                    {/* Reorder controls — top sport shows on homepage first */}
                                    <div className="mt-6 flex shrink-0 flex-col gap-1">
                                        <button
                                            type="button"
                                            onClick={() => moveSport(i, -1)}
                                            disabled={i === 0}
                                            aria-label={`Move ${s.name || "sport"} up (show earlier)`}
                                            title="Move up (appears earlier on homepage)"
                                            className="inline-flex h-5 w-11 items-center justify-center rounded-md border border-evergreen/15 bg-surface text-evergreen transition-colors hover:bg-mint disabled:cursor-not-allowed disabled:opacity-30"
                                        >
                                            <ChevronUp size={14} aria-hidden />
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => moveSport(i, 1)}
                                            disabled={i === f.sportConfigs.length - 1}
                                            aria-label={`Move ${s.name || "sport"} down (show later)`}
                                            title="Move down (appears later on homepage)"
                                            className="inline-flex h-5 w-11 items-center justify-center rounded-md border border-evergreen/15 bg-surface text-evergreen transition-colors hover:bg-mint disabled:cursor-not-allowed disabled:opacity-30"
                                        >
                                            <ChevronDown size={14} aria-hidden />
                                        </button>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => updateSport(i, { active: !s.active })}
                                        className={`mt-6 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition-colors ${s.active
                                            ? "bg-mint text-teal"
                                            : "bg-evergreen/10 text-evergreen/50"
                                            }`}
                                        aria-label={`${s.name || "Sport"} active`}
                                        aria-pressed={s.active}
                                        title={s.active ? "Active (click to disable)" : "Disabled (click to activate)"}
                                    >
                                        <span aria-hidden className={`size-2.5 rounded-full ${s.active ? "bg-teal" : "bg-evergreen/40"}`} />
                                    </button>
                                </div>

                                {/* Slug (read-only, auto-derived) */}
                                <div className="flex items-center justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-2">
                                        <span className="text-xs font-semibold text-evergreen/60">ID:</span>
                                        <code className="min-w-0 break-all rounded bg-mint/60 px-2 py-0.5 text-xs font-mono text-teal">
                                            {s.id || slugify(s.name) || "(enter name)"}
                                        </code>
                                    </div>
                                    <span className="text-xs font-bold text-evergreen/50" title="Display order on homepage">
                                        #{i + 1}
                                    </span>
                                </div>

                                {/* Sport-wise advance payment for day and night slots: 0–100% or a fixed ৳ amount */}
                                <fieldset className="space-y-2">
                                    <legend className="text-sm font-semibold">Advance payment</legend>
                                    <div className="grid gap-3 sm:grid-cols-2">
                                        <div className="space-y-2">
                                            <Select
                                                label={`Day payment type · ${DAY_WINDOW_LABEL}`}
                                                value={s.advanceType}
                                                error={fields[`sportConfigs.${i}.advanceType`]}
                                                onChange={(e) => updateSport(i, { advanceType: e.target.value as AdvanceType })}
                                            >
                                                <option value="PERCENT">Percentage (%)</option>
                                                <option value="FIXED">Fixed Amount (৳)</option>
                                            </Select>
                                            {s.advanceType === "FIXED" ? (
                                                <Input
                                                    label={`Day (৳) · ${DAY_WINDOW_LABEL}`}
                                                    type="number"
                                                    inputMode="numeric"
                                                    min={0}
                                                    step={1}
                                                    value={s.advanceFixedAmount}
                                                    error={advErrors[`sportConfigs.${i}.advanceFixedAmount`] ?? fields[`sportConfigs.${i}.advanceFixedAmount`]}
                                                    onChange={(e) => updateSport(i, { advanceFixedAmount: e.target.value })}
                                                />
                                            ) : (
                                                <Input
                                                    label={`Day (%) · ${DAY_WINDOW_LABEL}`}
                                                    type="number"
                                                    inputMode="numeric"
                                                    min={0}
                                                    max={100}
                                                    value={s.advancePercent}
                                                    error={advErrors[`sportConfigs.${i}.advancePercent`] ?? fields[`sportConfigs.${i}.advancePercent`]}
                                                    onChange={(e) => updateSport(i, { advancePercent: e.target.value })}
                                                />
                                            )}
                                        </div>
                                        <div className="space-y-2">
                                            <Select
                                                label={`Night payment type · ${NIGHT_WINDOW_LABEL}`}
                                                value={s.nightAdvanceType}
                                                error={fields[`sportConfigs.${i}.nightAdvanceType`]}
                                                onChange={(e) => updateSport(i, { nightAdvanceType: e.target.value as AdvanceType })}
                                            >
                                                <option value="PERCENT">Percentage (%)</option>
                                                <option value="FIXED">Fixed Amount (৳)</option>
                                            </Select>
                                            {s.nightAdvanceType === "FIXED" ? (
                                                <Input
                                                    label={`Night (৳) · ${NIGHT_WINDOW_LABEL}`}
                                                    type="number"
                                                    inputMode="numeric"
                                                    min={0}
                                                    step={1}
                                                    value={s.nightAdvanceFixedAmount}
                                                    error={advErrors[`sportConfigs.${i}.nightAdvanceFixedAmount`] ?? fields[`sportConfigs.${i}.nightAdvanceFixedAmount`]}
                                                    onChange={(e) => updateSport(i, { nightAdvanceFixedAmount: e.target.value })}
                                                />
                                            ) : (
                                                <Input
                                                    label={`Night (%) · ${NIGHT_WINDOW_LABEL}`}
                                                    type="number"
                                                    inputMode="numeric"
                                                    min={0}
                                                    max={100}
                                                    value={s.nightAdvancePercent}
                                                    error={advErrors[`sportConfigs.${i}.nightAdvancePercent`] ?? fields[`sportConfigs.${i}.nightAdvancePercent`]}
                                                    onChange={(e) => updateSport(i, { nightAdvancePercent: e.target.value })}
                                                />
                                            )}
                                        </div>
                                    </div>
                                    <p className="text-xs text-evergreen/70">
                                        Percentage: any whole number from 0 to 100 (100 = full payment online). Fixed amount: whole taka, 0 or more; if the booking costs less, only the booking total is taken. 0 = no advance (the full price is paid at the venue).
                                    </p>
                                </fieldset>

                                {/* Image upload */}
                                <ImageUpload
                                    label="Hero background"
                                    value={s.image}
                                    onChange={(url) => updateSport(i, { image: url })}
                                    folder="kaziturf/sports"
                                    publicIdPrefix={`sport-${s.id || i}`}
                                    hint="Shown behind the homepage hero."
                                    error={fields[`sportConfigs.${i}.image`]}
                                />

                                {/* Delete button */}
                                <button
                                    type="button"
                                    onClick={() => removeSport(i)}
                                    aria-label={`Remove ${s.name || "this sport"}`}
                                    className="flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg border border-evergreen/10 text-sm font-semibold text-booked transition-colors hover:bg-booked-soft"
                                >
                                    <Trash2 size={16} aria-hidden /> Remove sport
                                </button>
                            </div>
                        ))}
                    </div>

                    {/* Hidden sports list — derived from sportConfigs on submit */}
                    <input type="hidden" value={f.sportConfigs.map(s => s.name).join(",")} readOnly />
                </div>

                {saved && !error && (
                    <p role="status" className="flex items-start gap-2 rounded-xl bg-emerald/20 p-3 text-sm font-medium">
                        <CheckCircle2 size={18} aria-hidden className="mt-0.5 shrink-0 text-teal" /> Venue saved.
                    </p>
                )}
                {/* Cancel = discard unsaved edits (back to what the server has). */}
                <FormActions
                    busy={busy}
                    error={error}
                    label="Save changes"
                    onCancel={() => {
                        setF(buildVenueFormState(venue, defaultAdvance));
                        setAdvErrors({});
                        setSaved(false);
                    }}
                />
            </form>

            {/* Sport cascade-delete confirmation modal — dynamic per sport */}
            <SideSheet
                open={!!deletingSport}
                onClose={() => setDeletingSport(null)}
                title={deletingSport ? `Delete ${deletingSport.name}` : "Delete sport"}
                description="This permanently deletes the sport, all its fields, all slot prices, and the sport's hero image on Cloudinary."
                icon={Trash2}
            >
                {deletingSport && (
                    <div className="space-y-4">
                        <div className="rounded-xl bg-booked-soft p-3 text-sm">
                            <p className="flex items-start gap-2 font-semibold text-booked">
                                <AlertTriangle size={18} aria-hidden className="mt-0.5 shrink-0" />
                                This will remove:
                            </p>
                            <ul className="mt-2 list-disc space-y-1 pl-7 text-booked/90">
                                <li>The sport <strong>{deletingSport.name}</strong> from the venue</li>
                                <li>Every field (pitch) assigned to <strong>{deletingSport.name}</strong></li>
                                <li>Every slot price for those fields</li>
                                <li>The sport&apos;s hero background image from Cloudinary</li>
                            </ul>
                            <p className="mt-2 text-booked/80">
                                Existing bookings stay valid; only new bookings are affected.
                            </p>
                        </div>

                        <Input
                            label={`Type ${requiredConfirmText} to confirm`}
                            value={confirmText}
                            onChange={(e) => {
                                setConfirmText(e.target.value);
                                setDeleteError(null);
                            }}
                            placeholder={requiredConfirmText}
                            autoComplete="off"
                            hint={`Sport-wise confirmation: e.g. football_delete, cricket_delete`}
                            error={deleteError ?? undefined}
                        />

                        <div className="flex gap-2">
                            <Button
                                variant="danger"
                                className="flex-1"
                                disabled={
                                    deleteBusy ||
                                    confirmText.trim().toLowerCase() !== requiredConfirmText
                                }
                                onClick={confirmDeleteSport}
                            >
                                {deleteBusy ? "Deleting…" : `Delete ${deletingSport.name}`}
                            </Button>
                            <Button
                                variant="ghost"
                                onClick={() => setDeletingSport(null)}
                                disabled={deleteBusy}
                            >
                                Cancel
                            </Button>
                        </div>
                    </div>
                )}
            </SideSheet>
        </Card>
    );
}