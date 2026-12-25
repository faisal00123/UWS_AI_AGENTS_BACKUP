/**
 * Shared shapes for the Apify discovery adapters (Step 2).
 *
 * DiscoveredLead is aligned with DiscoveryCandidate in discovery-runs.ts
 * (displayName / category / city / email / phone / websiteUrl) so the
 * qualified gate can actually judge it. The first draft used
 * business/website/stage fields and carried no category or city, which
 * meant isQualifiedLead would have rejected every single result.
 */

export type ScraperSource = "google_maps" | "linkedin" | "website";

export interface DiscoveryParams {
  city: string;
  niche: string;
  limit: number;
}

export interface DiscoveredLead {
  displayName: string;
  category: string | null;
  city: string | null;
  email: string | null;
  phone: string | null;
  websiteUrl: string | null;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Provenance URL for the listing itself (Maps place, LinkedIn page, site). */
  sourceUrl: string | null;
  source: ScraperSource;
}

export interface ScraperRunOutput {
  candidates: DiscoveredLead[];
  /** Actor-reported cost in USD when Apify returns it; null when unknown. */
  actualCostUsd: number | null;
}

export interface ScraperAdapter {
  source: ScraperSource;
  run(params: DiscoveryParams): Promise<ScraperRunOutput>;
}

/** First non-empty string from strings / string arrays, else null. */
export function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const found = value.find(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      );
      if (found) return found.trim();
    }
  }
  return null;
}

/**
 * City for the qualified gate. Uses the listing's own city when present.
 * When the actor omits it, the requested city is used ONLY if the address
 * or location text actually contains it, so the gate is never fed a city
 * we invented.
 */
export function resolveCity(
  ownCity: string | null,
  locationText: string | null,
  requestedCity: string,
): string | null {
  if (ownCity) return ownCity;
  if (
    locationText &&
    locationText.toLowerCase().includes(requestedCity.trim().toLowerCase())
  ) {
    return requestedCity;
  }
  return null;
}
