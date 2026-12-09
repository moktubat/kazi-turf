// One place for page metadata and structured data, so titles, descriptions, canonical URLs and
// social previews stay consistent. Uses only business facts from data/site (owner-supplied).
import type { Metadata } from "next";
import { site } from "@/data/site";

/** The site logo (500×500). Used as the schema.org logo; social previews use SOCIAL_IMAGE. */
export const SHARE_IMAGE = { url: "/sports/logo2.png", width: 500, height: 500, alt: `${site.name} logo` };

/**
 * Social sharing thumbnail (public/social_thumb.jpg) for WhatsApp, Facebook, Messenger, LinkedIn,
 * Telegram and X. Absolute HTTPS URL; declared at the file's real size (1561×816, ≈1.91:1).
 */
export const SOCIAL_IMAGE = {
    url: `${site.url}/social_thumb.jpg`,
    width: 1561,
    height: 816,
    type: "image/jpeg",
    alt: `${site.name}: indoor football, cricket and badminton in Bogura`,
};

/** Default <title> and description for pages that do not set their own. */
export const DEFAULT_TITLE = `${site.name} | Indoor Football, Cricket & Badminton in Bogura`;

/**
 * Metadata for one public page: its own title, description, canonical URL and social preview.
 * `path` is the page's path ("/" for home). The title template adds " | Kazi Sports Arena".
 */
export function pageMetadata(p: { path: string; title?: string; description: string }): Metadata {
    const fullTitle = p.title ? `${p.title} | ${site.name}` : DEFAULT_TITLE;
    return {
        ...(p.title ? { title: p.title } : { title: { absolute: DEFAULT_TITLE } }),
        description: p.description,
        alternates: { canonical: p.path },
        openGraph: {
            type: "website",
            locale: "en_US",
            url: p.path,
            siteName: site.name,
            title: fullTitle,
            description: p.description,
            images: [SOCIAL_IMAGE],
        },
        twitter: {
            card: "summary_large_image",
            title: fullTitle,
            description: p.description,
            images: [{ url: SOCIAL_IMAGE.url, alt: SOCIAL_IMAGE.alt }],
        },
    };
}

/** Private pages (sign-in, account, admin): kept out of search results. */
export const NOINDEX: Metadata["robots"] = { index: false, follow: false };

/**
 * schema.org structured data for the venue. Only verified facts: name, contact details, address
 * as supplied (no street number or coordinates invented), 24/7 hours, sports offered and how
 * customers pay (bKash advance online, balance in cash at the venue).
 */
export function businessJsonLd(venue: { name?: string; mapUrl?: string; sports?: string[] }) {
    return {
        "@context": "https://schema.org",
        "@type": "SportsActivityLocation",
        "@id": `${site.url}/#venue`,
        name: site.name,
        alternateName: site.shortName,
        description: site.seoDescription,
        url: site.url,
        logo: `${site.url}${SHARE_IMAGE.url}`,
        image: `${site.url}${SHARE_IMAGE.url}`,
        telephone: site.phone,
        email: site.email,
        address: {
            "@type": "PostalAddress",
            streetAddress: site.address.area,
            addressLocality: site.address.city,
            addressCountry: site.address.countryCode,
        },
        ...(venue.mapUrl ? { hasMap: venue.mapUrl } : {}),
        openingHoursSpecification: [
            {
                "@type": "OpeningHoursSpecification",
                dayOfWeek: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
                opens: "00:00",
                closes: "23:59",
            },
        ],
        ...(venue.sports?.length ? { sport: venue.sports } : {}),
        currenciesAccepted: site.currency,
        paymentAccepted: "bKash, Cash",
    };
}

/**
 * JSON for an inline <script type="application/ld+json">. Every "<" becomes the JSON escape
 * \u003c, so stored text (venue name, map URL, sports) can never close the tag. The source
 * needs a double backslash: "\u003c" in a JS string literal is just "<" again (a no-op).
 */
export function jsonLdHtml(data: unknown): string {
    return JSON.stringify(data).replace(/</g, "\\u003c");
}
