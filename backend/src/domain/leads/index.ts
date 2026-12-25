/**
 * Single entry point for Apify discovery adapters.
 * discovery-runs.ts calls runScraper only after validation, caps and the
 * token check have passed. Imports carry .ts extensions like the rest of
 * the codebase (NodeNext); extensionless imports fail at runtime here.
 */
import { googleMapsAdapter } from "./google-maps.adapter.ts";
import { linkedinAdapter } from "./linkedin.adapter.ts";
import { websiteAdapter } from "./website.adapter.ts";
import type {
  DiscoveryParams,
  ScraperAdapter,
  ScraperRunOutput,
  ScraperSource,
} from "./types.ts";

const ADAPTERS: Record<ScraperSource, ScraperAdapter> = {
  google_maps: googleMapsAdapter,
  linkedin: linkedinAdapter,
  website: websiteAdapter,
};

export async function runScraper(
  scraper: ScraperSource,
  params: DiscoveryParams,
): Promise<ScraperRunOutput> {
  const adapter = ADAPTERS[scraper];
  if (!adapter) {
    throw new Error(
      `Unknown scraper "${scraper}". Expected one of: ${Object.keys(ADAPTERS).join(", ")}`,
    );
  }
  return adapter.run(params);
}

export type { DiscoveredLead, DiscoveryParams, ScraperRunOutput, ScraperSource } from "./types.ts";
