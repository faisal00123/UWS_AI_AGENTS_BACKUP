/**
 * LinkedIn discovery via Apify HarvestAPI profile search.
 *
 * Actor: harvestapi/linkedin-profile-search, no LinkedIn login or
 * cookies from the owner. Swapped 2026-12-18 after the previous
 * public-page actor (alfalfa) was blocked by LinkedIn HTTP 999/429
 * and returned 0 candidates, and public company pages carry no
 * phone or email anyway.
 *
 * Search: niche as keyword query, city as location filter, email
 * search mode on. Each profile maps to its current company as the
 * lead. Phone is not a LinkedIn field, so when a company website
 * is present the adapter crawls homepage + /contact for a published
 * phone number. Gate in discovery-runs.ts still requires name +
 * city + email + phone, overfetch scans until limit fills.
 *
 * Cost: about $10/1,000 profiles with email search on free plan,
 * plus search-page charges. Charge ceiling sized to scan limit
 * protects the free tier; monthly budget guard stays outer wall.
 */
import { getApifyClient, runCostUsd } from "./apify-client.ts";
import {
  firstString,
  resolveCity,
  type DiscoveredLead,
  type DiscoveryParams,
  type ScraperAdapter,
  type ScraperRunOutput,
} from "./types.ts";

const ACTOR_ID = "harvestapi/linkedin-profile-search";

interface HarvestItem {
  firstName?: string;
  lastName?: string;
  headline?: string;
  email?: string;
  emails?: ({ email?: string } | string)[];
  websites?: string[];
  companyWebsites?: string[];
  phone?: string;
  linkedinUrl?: string;
  url?: string;
  location?: { linkedinText?: string; city?: string } | string;
  currentPosition?: {
    companyName?: string;
    companyWebsite?: string;
    website?: string;
    title?: string;
  }[];
  experience?: {
    companyName?: string;
    companyWebsite?: string;
    website?: string;
    title?: string;
  }[];
  companyName?: string;
  companyWebsite?: string;
  website?: string;
  industry?: string;
}

function locationText(item: HarvestItem): string | null {
  if (typeof item.location === "string") return item.location;
  return firstString(item.location?.linkedinText, item.location?.city);
}

/** Published phone from company homepage + /contact, best effort. */
async function phoneFromWebsite(website: string): Promise<string | null> {
  let origin: string;
  try {
    origin = new URL(
      website.startsWith("http") ? website : `https://${website}`,
    ).origin;
  } catch {
    return null;
  }
  for (const path of ["", "/contact"]) {
    try {
      const res = await fetch(`${origin}${path}`, {
        signal: AbortSignal.timeout(4000),
        headers: { "User-Agent": "UWS-AI-Agent/1.0 (lead discovery)" },
      });
      if (!res.ok) continue;
      const text = (await res.text()).slice(0, 300_000);
      const match = text.match(
        /(?:\+92|0)[\s-]?\d{3}[\s-]?\d{7}|\+?\d[\d\s-]{9,14}\d/,
      );
      if (match) return match[0].trim();
    } catch {
      // One dead site must not fail the run.
    }
  }
  return null;
}


/** Phone via Google Maps lookup for company + city, contacts on. */
async function phoneFromSearch(
  client: ReturnType<typeof getApifyClient>,
  company: string,
  city: string,
): Promise<string | null> {
  try {
    const run = await client.actor("compass/crawler-google-places").call(
      {
        searchStringsArray: [company],
        locationQuery: `${city}, Pakistan`,
        maxCrawledPlacesPerSearch: 1,
        scrapeContacts: true,
        maximumLeadsEnrichmentRecords: 0,
      },
      { maxTotalChargeUsd: 0.05 },
    );
    const { items } = await client.dataset(run.defaultDatasetId).listItems({ limit: 1 });
    const first = items[0] as { phone?: string; phoneUnformatted?: string } | undefined;
    return first?.phone ?? first?.phoneUnformatted ?? null;
  } catch {
    return null;
  }
}

export const linkedinAdapter: ScraperAdapter = {
  source: "linkedin",

  async run({ city, niche, limit }: DiscoveryParams): Promise<ScraperRunOutput> {
    const client = getApifyClient();
    const input = {
      searchQuery: niche,
      locations: [city],
      maxItems: limit,
      profileScraperMode: "Full + email search ($10 per 1k)",
    };
    let run;
    try {
      run = await client.actor(ACTOR_ID).call(input, {
        maxTotalChargeUsd: Math.max(0.05, limit * 0.02),
      });
    } catch {
      // Mode enum spelling drift: retry plain mode name once.
      run = await client.actor(ACTOR_ID).call(
        { ...input, profileScraperMode: "Full + email search" },
        { maxTotalChargeUsd: Math.max(0.05, limit * 0.02) },
      );
    }

    const { items } = await client
      .dataset(run.defaultDatasetId)
      .listItems({ limit });

    const candidates: DiscoveredLead[] = await Promise.all(
      (items as HarvestItem[]).map(async (item) => {
      const position = item.currentPosition?.[0] ?? item.experience?.[0];
      const company = firstString(item.companyName, position?.companyName);
      const person = [item.firstName, item.lastName]
        .filter(Boolean)
        .join(" ")
        .trim();
      const website = firstString(
        item.companyWebsite,
        item.website,
        item.companyWebsites,
        item.websites,
        position?.companyWebsite,
        position?.website,
      );
      const emailFromArray = item.emails
        ?.map((e) => (typeof e === "string" ? e : e.email))
        .find((e) => e && e.includes("@"));
      let phone =
        firstString(item.phone) ??
        (website && (item.email || emailFromArray)
          ? await phoneFromWebsite(website)
          : null);
      if (!phone && (item.email || emailFromArray) && company) {
        phone = await phoneFromSearch(client, company, city);
      }
      return {
        displayName: company ?? person,
        category: niche,
        city: resolveCity(null, locationText(item), city),
        email: firstString(item.email) ?? emailFromArray ?? null,
        phone,
        websiteUrl: website,
        address: locationText(item),
        latitude: null,
        longitude: null,
        sourceUrl: firstString(item.linkedinUrl, item.url),
        source: "linkedin" as const,
      };
      }),
    );

    return {
      candidates: candidates.filter((c) => c.displayName.length >= 2),
      actualCostUsd: runCostUsd(run),
    };
  },
};
