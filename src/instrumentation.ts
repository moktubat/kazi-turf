// Runs once when a server instance starts. Production only: lists missing or unsafe
// configuration by NAME (never by value) so a bad deploy is obvious in the logs.
// It does not stop the server; each feature still refuses safely on its own.
export function register() {
    if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NODE_ENV !== "production") return;

    const env = process.env;
    const problems: string[] = [];
    const need = (name: string, why: string) => {
        if (!env[name]) problems.push(`${name} is not set (${why})`);
    };

    need("MONGODB_URI", "database");
    need("AUTH_URL", "bKash return URL and password-reset links");
    need("CRON_SECRET", "cron endpoint and email-code hashing");
    need("RESEND_API_KEY", "all emails, including sign-up codes");
    need("EMAIL_FROM", "sender on the verified domain; without it customers get no email");
    for (const n of ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]) need(n, "image uploads");
    // bKash accepts either the canonical BKASH_* names or the BKASH_CHECKOUT_URL_* spellings
    // from the merchant portal's credential file (see server/payments/bkash.ts).
    need("BKASH_BASE_URL", "online payments (v2 base URL, see docs/bkash-integration.md)");
    for (const [canonical, ...aliases] of [
        ["BKASH_APP_KEY", "BKASH_CHECKOUT_URL_APP_KEY"],
        ["BKASH_APP_SECRET", "BKASH_CHECKOUT_URL_APP_SECRET"],
        ["BKASH_USERNAME", "BKASH_CHECKOUT_URL_USER_NAME", "BKASH_CHECKOUT_URL_USERNAME"],
        ["BKASH_PASSWORD", "BKASH_CHECKOUT_URL_PASSWORD"],
    ] as const) {
        if (!aliases.some((a) => env[a]) && !env[canonical]) problems.push(`${canonical} is not set (online payments)`);
    }

    if (env.AUTH_URL && !env.AUTH_URL.startsWith("https://")) problems.push("AUTH_URL should start with https:// in production");
    if (env.AUTH_URL && /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(env.AUTH_URL)) problems.push("AUTH_URL points to a local address");
    if (env.CRON_SECRET && env.CRON_SECRET.length < 32) problems.push("CRON_SECRET is shorter than 32 characters");

    // bKash gateway hygiene: https, a bKash-owned host, and an explicit environment banner
    // (Sandbox vs LIVE) so a wrong base URL is obvious in the deploy log — by name only,
    // never a credential value.
    const bkashBase = env.BKASH_BASE_URL?.trim();
    let bkashEnv = "unknown host (payments will refuse to start)";
    if (bkashBase) {
        try {
            const u = new URL(bkashBase);
            const h = u.hostname.toLowerCase();
            if (u.protocol !== "https:") problems.push("BKASH_BASE_URL must start with https://");
            else if (!(h === "bka.sh" || h === "bkash.com" || h.endsWith(".bka.sh") || h.endsWith(".bkash.com"))) {
                problems.push("BKASH_BASE_URL is not a bKash gateway host (expected tokenized.sandbox.bka.sh or tokenized.pay.bka.sh)");
            } else {
                bkashEnv = h.includes("sandbox") ? "SANDBOX (tokenized.sandbox.bka.sh)" : "LIVE (tokenized.pay.bka.sh)";
            }
        } catch {
            problems.push("BKASH_BASE_URL is not a valid URL");
        }
    }

    if (problems.length > 0) {
        console.warn(`[config] Production configuration problems:\n  - ${problems.join("\n  - ")}`);
    }
    if (env.BKASH_BASE_URL || env.BKASH_APP_KEY || env.BKASH_CHECKOUT_URL_APP_KEY) {
        console.log(`[config] bKash environment: ${bkashEnv}`);
    }
}