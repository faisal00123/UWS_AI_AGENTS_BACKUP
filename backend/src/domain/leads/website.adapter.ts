/**
 * Website discovery via Apify, two steps:
 *   1. apify/google-search-scraper for "<niche> in <city>" to find
 *      candidate business websites. Its dataset items are search pages,
 *      each holding an organicResults array. The first draft read flat
 *      title/url items, which would have found zero candidates every run.
 *   2. apify/website-content-crawler on each candidate homepage, then
 *      email/phone are extracted from the page text.
 *
 * Category and city come from the search itself, so the qualified gate's
 * real test here is contactability: a real email, or a phone number.
 * Website is never required (Salman's order 2026-12-15).
 */
import { getApifyClient, runCostUsd } from "./apify-client.ts";
import {
  firstString,
  type DiscoveredLead,
  type DiscoveryParams,
  type ScraperAdapter,
  type ScraperRunOutput,
} from "./types.ts";

const SEARCH_ACTOR_ID = "apify/google-search-scraper";
const CRAWLER_ACTOR_ID = "vdrmota/contact-info-scraper";

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(?:\+92|0092|0)?3\d{2}[-.\s]?\d{7}|(?:\+92|0)\d{2,3}[-.\s]?\d{7,8}/;

/**
 * Hosts that are never the business itself: directories, social,
 * government, education and news. First live test 2026-12-15
 * (renewable energy, Karachi, limit 1) crawled a mofa.gov.pk article
 * because only social hosts were skipped. A government article is
 * generic data, exactly what Salman said he does not want.
 */
const SKIP_HOSTS = [
  "google.",
  "facebook.com",
  "instagram.com",
  "linkedin.com",
  "youtube.com",
  "twitter.com",
  "x.com",
  "wikipedia.org",
  ".gov.pk",
  ".gov",
  ".edu.pk",
  ".edu",
  "dawn.com",
  "tribune.com.pk",
  "thenews.com.pk",
  "geo.tv",
  "arynews.tv",
  "brecorder.com",
  "pakistantoday.com.pk",
];

interface SearchPageItem {
  organicResults?: { title?: string; url?: string }[];
  // Some actor versions flatten results; accept both shapes.
  title?: string;
  url?: string;
}

interface CrawledPage {
  url?: string;
  text?: string;
  emails?: string[];
  phones?: string[];
  domain?: string;
  metadata?: { title?: string };
}

function candidateUrls(items: SearchPageItem[], limit: number): string[] {
  const urls: string[] = [];
  const seenHosts = new Set<string>();
  const flat: { title?: string; url?: string }[] = [];
  for (const item of items) {
    if (Array.isArray(item.organicResults)) flat.push(...item.organicResults);
    else if (item.url) flat.push(item);
  }
  // Company homepages first: shallow paths beat deep article paths.
  const ranked = [...flat].sort((a, b) => {
    const depth = (url?: string) => {
      try {
        return new URL(url ?? "").pathname.split("/").filter(Boolean).length;
      } catch {
        return 99;
      }
    };
    return depth(a.url) - depth(b.url);
  });
  for (const result of ranked) {
    if (!result.url || urls.length >= limit) continue;
    let host: string;
    try {
      host = new URL(result.url).hostname.replace(/^www\./, "");
    } catch {
      continue;
    }
    if (SKIP_HOSTS.some((skip) => host.includes(skip))) continue;
    if (seenHosts.has(host)) continue;
    seenHosts.add(host);
    urls.push(result.url);
  }
  return urls;
}

export const websiteAdapter: ScraperAdapter = {
  source: "website",

  async run({ city, niche, limit }: DiscoveryParams): Promise<ScraperRunOutput> {
    const client = getApifyClient();

    const searchRun = await client.actor(SEARCH_ACTOR_ID).call({
      // "company" in the query pushes business sites above articles.
      queries: `${niche} company in ${city} Pakistan`,
      maxPagesPerQuery: 1,
      resultsPerPage: Math.min(Math.max(limit * 2, 10), 20),
    });
    const { items: searchItems } = await client
      .dataset(searchRun.defaultDatasetId)
      .listItems();

    const urls = candidateUrls(searchItems as SearchPageItem[], limit);
    if (urls.length === 0) {
      return { candidates: [], actualCostUsd: runCostUsd(searchRun) };
    }

    // Homepage plus /contact: Pakistani business sites often publish
    // email and phone only on the contact page, and homepage-only
    // crawling was a direct cause of not_contactable rejections.
    const startUrls = urls.flatMap((url) => {
      try {
        const origin = new URL(url).origin;
        return [{ url }, { url: `${origin}/contact` }, { url: `${origin}/contact-us` }];
      } catch {
        return [{ url }];
      }
    });
    const crawlRun = await client.actor(CRAWLER_ACTOR_ID).call(
      { startUrls: urls.map((url) => ({ url })), maxDepth: 1, maxRequestsPerStartUrl: 3 },
      { maxTotalChargeUsd: Math.max(0.05, limit * 0.01) },
    );
    const { items: pages } = await client
      .dataset(crawlRun.defaultDatasetId)
      .listItems();

    // Merge homepage and contact page text per host into one candidate.
    const byHost = new Map<string, { title: string | null; url: string; text: string }>();
    for (const page of pages as CrawledPage[]) {
      if (!page.url) continue;
      let host = "";
      try {
        host = new URL(page.url).hostname.replace(/^www\./, "");
      } catch {
        continue;
      }
      const existing = byHost.get(host);
      if (existing) {
        existing.text += `\n${page.text ?? ""} ${(page.emails ?? []).join(" ")} ${(page.phones ?? []).join(" ")}`;
        existing.title ??= firstString(page.metadata?.title);
      } else {
        byHost.set(host, {
          title: firstString(page.metadata?.title),
          url: page.url,
          text: `${page.text ?? ""} ${(page.emails ?? []).join(" ")} ${(page.phones ?? []).join(" ")}`,
        });
      }
    }

    const candidates: DiscoveredLead[] = await Promise.all(
      [...byHost.entries()].map(async ([host, page]) => {
        if (!EMAIL_RE.test(page.text)) {
          // Crawler text strips mailto links; raw HTML keeps them.
          try {
            const res = await fetch(page.url, {
              signal: AbortSignal.timeout(5000),
              headers: { "User-Agent": "UWS-AI-Agent/1.0 (lead discovery)" },
            });
            if (res.ok) page.text += `\n${(await res.text()).slice(0, 300_000)}`;
          } catch {}
          EMAIL_RE.lastIndex = 0;
        }
        const emails = page.text.match(EMAIL_RE) ?? [];
        const phoneMatch = page.text.match(PHONE_RE);
        return {
          displayName: page.title ?? host,
          category: niche,
          city,
          email: emails[0] ?? null,
          phone: phoneMatch ? phoneMatch[0] : null,
          websiteUrl: page.url,
          address: null,
          latitude: null,
          longitude: null,
          sourceUrl: page.url,
          source: "website" as const,
        };
      }),
    ).then((list) => list.filter((c) => c.displayName.length >= 2));

    const searchCost = runCostUsd(searchRun);
    const crawlCost = runCostUsd(crawlRun);
    return {
      candidates,
      actualCostUsd:
        searchCost === null && crawlCost === null
          ? null
          : (searchCost ?? 0) + (crawlCost ?? 0),
    };
  },
};
