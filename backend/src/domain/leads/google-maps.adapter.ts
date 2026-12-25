/**
 * Google Places API (New) discovery. Text Search gives name,
 * category, address, phone, website. No email field exists, so
 * email is extracted from the business website homepage and
 * contact pages. Area query variants expand past the
 * 60-results-per-query ceiling. Dedupe in discovery-runs.ts:
 * merged old leads do not count toward the limit, scanning
 * continues to new candidates, so reruns return fresh leads.
 */
import {
  firstString,
  resolveCity,
  type DiscoveredLead,
  type DiscoveryParams,
  type ScraperAdapter,
  type ScraperRunOutput,
} from "./types.ts";
import { getApifyClient, runCostUsd } from "./apify-client.ts";

const SEARCH_URL = "https://places.googleapis.com/v1/places:searchText";
const FIELD_MASK =
  "places.id,places.displayName,places.primaryTypeDisplayName,places.types," +
  "places.formattedAddress,places.nationalPhoneNumber,places.internationalPhoneNumber," +
  "places.websiteUri,places.location,places.googleMapsUri,nextPageToken";

const AREAS: Record<string, string[]> = {
  karachi: ["Clifton", "DHA", "Gulshan-e-Iqbal", "North Nazimabad", "PECHS", "Bahadurabad", "Saddar", "Korangi", "Malir", "Gulistan-e-Johar", "Federal B Area", "Nazimabad"],
  lahore: ["Gulberg", "DHA", "Johar Town", "Model Town", "Cantt", "Wapda Town", "Bahria Town", "Valencia Town", "Faisal Town", "Muslim Town"],
  islamabad: ["F-6", "F-7", "F-8", "F-10", "F-11", "G-9", "G-11", "Blue Area", "DHA", "Bahria Town"],
  rawalpindi: ["Saddar", "Bahria Town", "DHA", "Satellite Town", "Chaklala"],
};

interface Place {
  id?: string;
  displayName?: { text?: string };
  primaryTypeDisplayName?: { text?: string };
  types?: string[];
  formattedAddress?: string;
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  websiteUri?: string;
  location?: { latitude?: number; longitude?: number };
  googleMapsUri?: string;
}

function apiKey(): string {
  const key = process.env.GOOGLE_PLACES_API_KEY ?? process.env.GOOGLE_MAPS_API_KEY;
  if (!key) throw new Error("GOOGLE_PLACES_API_KEY is not set in backend .env");
  return key;
}

async function searchPage(
  query: string,
  pageToken?: string,
): Promise<{ places: Place[]; nextPageToken?: string }> {
  const res = await fetch(SEARCH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey(),
      "X-Goog-FieldMask": FIELD_MASK,
    },
    body: JSON.stringify({
      textQuery: query,
      pageSize: 20,
      ...(pageToken ? { pageToken } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Google Places API HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as { places?: Place[]; nextPageToken?: string };
  return { places: data.places ?? [], nextPageToken: data.nextPageToken };
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BAD_EMAIL =
  /(example|sentry|wixpress|cloudflare|googleapis|schema\.org|\.png|\.jpg|\.jpeg|\.gif|\.webp|\.svg)/i;

async function emailFromWebsite(website: string): Promise<string | null> {
  let origin: string;
  try {
    origin = new URL(website).origin;
  } catch {
    return null;
  }
  for (const url of [website, `${origin}/contact`, `${origin}/contact-us`]) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "UWS-AI-Agent/1.0 (lead discovery)" },
        signal: AbortSignal.timeout(4000),
        redirect: "follow",
      });
      if (!res.ok) continue;
      const html = await res.text();
      const found = (html.match(EMAIL_RE) ?? []).find((e) => !BAD_EMAIL.test(e));
      if (found) return found.toLowerCase();
    } catch {
      // Website down or slow: honest null, gate decides.
    }
  }
  return null;
}

async function apifyRun({ city, niche, limit }: DiscoveryParams): Promise<ScraperRunOutput> {
  const client = getApifyClient();
  const searches = [niche];
  const perSearch = limit;
  const run = await client.actor("compass/crawler-google-places").call({
    searchStringsArray: searches,
    locationQuery: `${city}, Pakistan`,
    maxCrawledPlacesPerSearch: perSearch,
    language: "en",
    scrapeContacts: true,
    scrapeSocialMediaProfiles: { facebooks: false, instagrams: false, youtubes: false, tiktoks: false, twitters: false },
    maximumLeadsEnrichmentRecords: 0,
    maxCompetitorsToAnalyze: 0,
  });
  const { items } = await client.dataset(run.defaultDatasetId).listItems({ limit });
  const candidates: DiscoveredLead[] = (items as Record<string, unknown>[]).map((item) => ({
    displayName: firstString(item.title, item.name) ?? "",
    category: firstString(item.categoryName, item.categories) ?? niche,
    city: resolveCity(firstString(item.city), firstString(item.address), city),
    email: firstString(item.email, item.emails),
    phone: firstString(item.phone, item.phoneUnformatted),
    websiteUrl: firstString(item.website),
    address: firstString(item.address),
    latitude: typeof (item.location as { lat?: number } | undefined)?.lat === "number" ? (item.location as { lat: number }).lat : null,
    longitude: typeof (item.location as { lng?: number } | undefined)?.lng === "number" ? (item.location as { lng: number }).lng : null,
    sourceUrl: firstString(item.url),
    source: "google_maps" as const,
  })).filter((c) => c.displayName.length >= 2);
  return { candidates, actualCostUsd: runCostUsd(run) };
}

async function placesRun({ city, niche, limit }: DiscoveryParams): Promise<ScraperRunOutput> {
    const areas = AREAS[city.trim().toLowerCase()] ?? [];
    const queries = [
      `${niche} in ${city}, Pakistan`,
      `best ${niche} in ${city}, Pakistan`,
      `${niche} near ${city}, Pakistan`,
      ...areas.map((area) => `${niche} in ${area}, ${city}, Pakistan`),
    ];

    const seen = new Set<string>();
    const places: Place[] = [];

    for (const query of queries) {
      if (places.length >= limit) break;
      let pageToken: string | undefined;
      for (let page = 0; page < 3 && places.length < limit; page++) {
        const result = await searchPage(query, pageToken);
        for (const place of result.places) {
          const id = place.id ?? place.displayName?.text ?? "";
          if (!id || seen.has(id)) continue;
          seen.add(id);
          places.push(place);
          if (places.length >= limit) break;
        }
        pageToken = result.nextPageToken;
        if (!pageToken) break;
      }
    }

    const candidates: DiscoveredLead[] = await Promise.all(
      places.map(async (place) => {
        const website = firstString(place.websiteUri);
        const email = website ? await emailFromWebsite(website) : null;
        return {
          displayName: firstString(place.displayName?.text) ?? "",
          category:
            firstString(place.primaryTypeDisplayName?.text) ??
            firstString((place.types?.[0] ?? "").replaceAll("_", " ")) ??
            niche,
          city: resolveCity(null, firstString(place.formattedAddress), city),
          email,
          phone: firstString(
            place.internationalPhoneNumber,
            place.nationalPhoneNumber,
          ),
          websiteUrl: website,
          address: firstString(place.formattedAddress),
          latitude:
            typeof place.location?.latitude === "number"
              ? place.location.latitude
              : null,
          longitude:
            typeof place.location?.longitude === "number"
              ? place.location.longitude
              : null,
          sourceUrl: firstString(place.googleMapsUri),
          source: "google_maps" as const,
        };
      }),
    );

  return {
    candidates: candidates.filter((c) => c.displayName.length >= 2),
    actualCostUsd: null,
  };
}

export const googleMapsAdapter: ScraperAdapter = {
  source: "google_maps",
  async run(params: DiscoveryParams): Promise<ScraperRunOutput> {
    if (process.env.GOOGLE_PLACES_API_KEY ?? process.env.GOOGLE_MAPS_API_KEY) {
      return placesRun(params);
    }
    return apifyRun(params);
  },
};
