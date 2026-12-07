"use client";
import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * Square icon button that copies the FULL value to the clipboard (even when the text next
 * to it is truncated). Shows a tick for a moment after a successful copy.
 */
export function CopyButton({ value, label, className }: { value: string; label: string; className?: string }) {
    const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

    useEffect(() => {
        if (state === "idle") return;
        const t = setTimeout(() => setState("idle"), 2000);
        return () => clearTimeout(t);
    }, [state]);

    async function copy(e: React.MouseEvent) {
        e.stopPropagation(); // never also open the row / card it sits in
        try {
            await navigator.clipboard.writeText(value);
            setState("copied");
        } catch {
            setState("failed");
        }
    }

    const name = state === "copied" ? `Copied ${label}` : state === "failed" ? `Could not copy ${label}` : `Copy ${label}`;
    return (
        <button
            type="button"
            onClick={copy}
            aria-label={name}
            title={name}
            className={cn(
                "inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-evergreen/70 hover:bg-mint hover:text-teal focus-visible:outline-2 focus-visible:outline-teal",
                className
            )}
        >
            {state === "copied" ? <Check size={16} aria-hidden className="text-teal" /> : <Copy size={16} aria-hidden />}
        </button>
    );
}
