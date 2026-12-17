import { Car, Check, Droplets, Lightbulb } from "lucide-react";

const facilityIcon: Record<string, React.ElementType> = {
    Floodlights: Lightbulb,
    Parking: Car,
    Washroom: Droplets,
};

/** Facility pills (icon + text) for a field. Renders nothing when there are none. */
export function FacilityChips({ facilities, className = "" }: { facilities?: string[]; className?: string }) {
    if (!facilities || facilities.length === 0) return null;
    return (
        <ul className={`flex flex-wrap gap-1.5 ${className}`} aria-label="Facilities">
            {facilities.map((f) => {
                const Icon = facilityIcon[f] ?? Check;
                return (
                    <li
                        key={f}
                        className="inline-flex items-center gap-1.5 rounded-full border border-evergreen/10 bg-mint/60 px-2.5 py-1 text-xs font-medium"
                    >
                        <Icon size={13} aria-hidden className="text-teal" /> {f}
                    </li>
                );
            })}
        </ul>
    );
}
