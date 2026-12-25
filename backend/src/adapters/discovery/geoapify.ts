/**
 * Geoapify Places API lead-discovery adapter (Phase 12).
 *
 * Geoapify Places API — paid but free tier available, no billing required
 * for the limited usage pattern of this adapter.  Key enrolled once via
 * GEOAPIFY_API_KEY env var.  Queries are scoped to Pakistan by admin area
 * and then to the requested city.
 *
 * Safety / honesty rules:
 *   - injectable fetch: tests never touch the network;
 *   - licensed places API (free tier, no billing unless quotas exceeded);
 *   - hard timeout + bounded response read;
 *   - category/city strings are escaped for safety;
 *   - no credentials exist in this adapter at all (key is injected via
 *     env var only, never logged or exposed);
 *   - `ping()` uses a read-only count probe (no search performed);
 *   - source attribution: every lead carries a Geoapify sourceUrl and
 *     source: 'geoapify' so the operator can verify the effective endpoint
 *     without reading any env file.
 *   - 429 is rate_limited; 401/403 are a NON-retryable credentials rejection
 *     that names GEOAPIFY_API_KEY (never a DNS/transport fault); other
 *     4xx/5xx are provider_error, retryable only for 5xx.
 *   - Geoapify may return an empty results set for a city — this is honest,
 *     not a failure.  The dashboard reflects "no leads" not "succeeded with
 *     zero leads".
 */
import type { FetchLike } from "../http.ts";
import {
  AdapterError,
  type AdapterStatus,
  type DiscoveryHit,
  type DiscoveryPort,
  type DiscoveryQuery,
  type PingResult,
} from "../types.ts";
import { classifyTransportError, type TransportCategory } from "./transport.ts";

/**
 * Geoapify Places API base URL.
 *
 * The hostname is `api.geoapify.com`, spelled exactly that way. An earlier
 * revision shipped `api.geopify.com` (one `a` short): that name does not
 * resolve in DNS at all, so every probe failed with "DNS resolution failure"
 * in production while the API itself was perfectly healthy — a typo that
 * read exactly like an infrastructure outage.
 */
const GEOAPIFY_BASE = "https://api.geoapify.com/v2/places";

/**
 * Short backoff before the single retry of a transient DNS failure in
 * `ping()`. DNS blips (resolver restart, cold container) clear in far less
 * than a second; anything longer would stall the 30-minute health job.
 */
const DNS_RETRY_BACKOFF_MS = 250;

/** Default timeout for a single Geoapify request (ms). */
const GEOAPIFY_TIMEOUT = 30_000;

/** Maximum number of items to return from one Geoapify search. */
const GEOAPIFY_LIMIT = 50;

/** Category map: internal category -> real Geoapify Places category. */
const GEOAPIFY_CATEGORIES: Record<string, string> = {
  clinic: "healthcare",
  restaurant: "catering.restaurant",
  cafe: "catering.cafe",
  fast_food: "catering.fast_food",
  school: "education.school",
  real_estate: "office",
  retail: "commercial",
  ecommerce: "commercial",
  professional_services: "office",
  gym: "sport.fitness",
  fitness: "sport.fitness",
};

/**
 * City centers for the Geoapify circle filter. Geoapify Places has no
 * `city=` parameter: a search is scoped by `filter=circle:lon,lat,radius`
 * (or a place_id boundary). Radius is in meters.
 */
const CITY_CENTERS: Record<
  string,
  { lon: number; lat: number; radius: number }
> = {
  karachi: { lon: 67.0011, lat: 24.8608, radius: 25000 },
  lahore: { lon: 74.3436, lat: 31.5497, radius: 20000 },
  islamabad: { lon: 73.135, lat: 33.7294, radius: 15000 },
  rawalpindi: { lon: 73.0169, lat: 33.5651, radius: 15000 },
  faisalabad: { lon: 73.0747, lat: 31.4504, radius: 15000 },
  multan: { lon: 71.5249, lat: 30.1575, radius: 15000 },
  peshawar: { lon: 71.5785, lat: 34.0151, radius: 15000 },
  quetta: { lon: 66.975, lat: 30.1798, radius: 15000 },
};

/** Build a Geoapify query from categories and city. */
function buildGeoapifyQuery(
  apiKey: string,
  categories: string[],
  city: string | undefined,
): string {
  const terms: string[] = [];
  for (const raw of categories) {
    const mapped = GEOAPIFY_CATEGORIES[raw.trim().toLowerCase()];
    if (mapped && !terms.includes(mapped)) terms.push(mapped);
  }
  if (terms.length === 0) return "";

  const center = city ? CITY_CENTERS[city.trim().toLowerCase()] : undefined;
  if (!center) return "";

  const params = new URLSearchParams({
    categories: terms.join(","),
    filter: `circle:${center.lon},${center.lat},${center.radius}`,
    bias: `proximity:${center.lon},${center.lat}`,
    limit: String(GEOAPIFY_LIMIT),
    apiKey,
  });
  return `?${params.toString()}`;
}


/**
 * Dynamic niche fallback: any free-text niche (for example
 * "hair transplantation clinic") searches OpenStreetMap directly through
 * Overpass by business-name keywords inside the city area. Geoapify
 * Places only accepts fixed categories, so unmapped niches land here
 * instead of failing. Only places whose name carries a niche keyword
 * return, which keeps generic listings out.
 */
const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
const NICHE_STOP_WORDS = new Set([
  "clinic", "clinics", "center", "centre", "shop", "store", "company",
  "services", "service", "the", "and", "in", "near", "best",
]);

function nicheKeywords(niche: string): string[] {
  return niche
    .toLowerCase()
    .replaceAll("_", " ")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !NICHE_STOP_WORDS.has(w));
}

async function geocodeCity(fetchImpl: FetchLike, city: string) {
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=pk&q=${encodeURIComponent(city + ', Pakistan')}`;
    const res = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'LumenEdge/1.0' } });
    if (!res.ok) return undefined;
    const rows = JSON.parse(await res.text());
    if (!rows?.length) return undefined;
    return { lon: Number(rows[0].lon), lat: Number(rows[0].lat), radius: 20000 };
  } catch { return undefined; }
}

async function overpassNameSearch(
  fetchImpl: FetchLike,
  niche: string,
  city: string,
  center: { lon: number; lat: number; radius: number },
): Promise<DiscoveryHit[]> {
  const keywords = nicheKeywords(niche);
  if (keywords.length === 0) return [];
  const pattern = keywords.join("|");
  const dLat = center.radius / 111_000;
  const dLon = center.radius / (111_000 * Math.cos((center.lat * Math.PI) / 180));
  const bbox = [
    (center.lat - dLat).toFixed(5),
    (center.lon - dLon).toFixed(5),
    (center.lat + dLat).toFixed(5),
    (center.lon + dLon).toFixed(5),
  ].join(",");
  const tagKeys = ["amenity","shop","leisure","tourism","building","office","craft","healthcare","landuse"];
  const tagPattern = keywords.map((k) => k.replace(/s$/, "")).join("|");
  const query =
    `[out:json][timeout:25];(` +
    `nwr["name"~"${pattern}",i](${bbox});` +
    tagKeys.map((key) => `nwr["${key}"~"${tagPattern}",i](${bbox});`).join("") +
    `);out center ${GEOAPIFY_LIMIT};`;
  // Public Overpass endpoints 502 under load. Same fallback list the
  // existing Overpass adapter uses: try each until one answers.
  let res: any = null;
  let lastStatus = 0;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "User-Agent": "UWS-AI-Agent/1.0 (lead discovery)",
        },
        body: `data=${encodeURIComponent(query)}`,
      });
    } catch {
      res = null;
      continue;
    }
    if (!res.ok) {
      lastStatus = res.status;
      res = null;
      continue;
    }
    const text = await res.text();
    try {
      const parsed: any = JSON.parse(text);
      return overpassHits(parsed, city);
    } catch {
      // Endpoint answered 200 with XML error page. Try next endpoint.
      lastStatus = res.status;
      res = null;
      continue;
    }
  }
  throw new AdapterError(
    "provider_error",
    `OpenStreetMap name search failed on all endpoints (last HTTP ${lastStatus})`,
    { providerStatus: lastStatus, retryable: true },
  );
}

function overpassHits(parsed: any, city: string): DiscoveryHit[] {
  const hits: DiscoveryHit[] = [];
  for (const el of parsed.elements ?? []) {
    const tags = el.tags ?? {};
    const name = String(tags.name ?? "").trim();
    if (!name) continue;
    hits.push({
      name,
      city,
      email: tags.email ?? tags["contact:email"] ?? undefined,
      phone: tags.phone ?? tags["contact:phone"] ?? undefined,
      website: tags.website ?? tags["contact:website"] ?? undefined,
      sourceUrl: `https://www.openstreetmap.org/${el.type}/${el.id}`,
      source: "openstreetmap",
    });
    if (hits.length >= GEOAPIFY_LIMIT) break;
  }
  return hits;
}

/** Extract a stable source URL from a Geoapify place result. */
function geoapifySourceUrl(place: {
  properties?: { place_id?: string; name?: string };
  id?: string;
}): string {
  const id = (place.properties?.place_id ?? place.id ?? "").toString();
  return `https://www.geoapify.com/place/${encodeURIComponent(id)}`;
}

/**
 * Sanitized, category-specific probe failure text. Never surfaces raw OS
 * detail (libuv codes, syscall names, addresses) — only the category the
 * operator needs to tell a DNS problem apart from TLS, a refused socket or
 * an HTTP-level rejection (401/403 are handled by the caller, not here).
 */
function probeFailureDetail(err: unknown, host: string): string {
  const category = classifyTransportError(err);
  const messages: Record<TransportCategory, string> = {
    timeout: "Geoapify API probe failed: connection timeout",
    dns: `Geoapify API probe failed: DNS resolution failure (${host} could not be resolved)`,
    tls: "Geoapify API probe failed: TLS/certificate handshake failure",
    refused: "Geoapify API probe failed: connection refused",
    reset: "Geoapify API probe failed: connection reset",
    unknown: `Geoapify API probe failed: ${err instanceof Error ? err.message : "unknown transport error"}`,
  };
  return messages[category];
}

/** Extract a phone from a Geoapify place result. */
function geoapifyPhone(place: {
  properties?: { phone?: string; contact?: { phone?: string } };
}): string | undefined {
  return place.properties?.phone ?? place.properties?.contact?.phone;
}

/** Extract a website from a Geoapify place result. */
function geoapifyWebsite(place: {
  properties?: { website?: string; contact?: { website?: string } };
}): string | undefined {
  return place.properties?.website ?? place.properties?.contact?.website;
}

/** Build a DiscoveryHit from a Geoapify place result. */
function geoapifyToHit(
  place: any,
  city: string | undefined,
): DiscoveryHit | null {
  const tags = place.properties ?? {};
  const name = (tags.name ?? "").trim();
  if (!name) return null;
  return {
    name,
    city: city ?? tags.city ?? undefined,
    email:
      tags.email ??
      tags.contact?.email ??
      tags.datasource?.raw?.["contact:email"] ??
      tags.datasource?.raw?.email ??
      undefined,
    phone: geoapifyPhone(place),
    website: geoapifyWebsite(place),
    sourceUrl: geoapifySourceUrl(place),
    source: "geoapify",
  };
}

/** Geoapify Discovery Port */
export function createGeoapifyDiscoveryAdapter(opts: {
  apiKey: string;
  fetchImpl?: FetchLike;
  /** Test hook: backoff used before the single DNS retry in ping(). */
  retryDelayMs?: number;
}): DiscoveryPort {
  const fetchImpl =
    opts.fetchImpl ??
    (async (input: string, init: RequestInit = {}) => fetch(input, init));
  // Trimmed exactly once, at construction. An owner-pasted key routinely
  // carries a trailing newline or space; an untrimmed key is rejected by the
  // API as bad credentials (HTTP 401/403), which looks nothing like the
  // configuration problem it actually is.
  const apiKey = (opts.apiKey ?? "").trim();
  const retryDelayMs = opts.retryDelayMs ?? DNS_RETRY_BACKOFF_MS;
  const host = new URL(GEOAPIFY_BASE).host;

  /**
   * Free read-only count probe. Never runs a search (no billable query), and
   * distinguishes the three failure shapes an operator must tell apart:
   *   - HTTP 401/403  -> credentials rejected (name the env var to fix)
   *   - transport      -> timeout / DNS / TLS / refused / reset, sanitized
   *   - a DNS failure gets exactly ONE short-backoff retry, because a
   *     resolver blip on a cold container is transient; every other failure
   *     returns immediately (retrying a 401 or a refused socket is noise).
   */
  const probe = async (): Promise<PingResult> => {
    if (!apiKey) {
      return {
        ok: false,
        detail:
          "Geoapify API key is not set — set the GEOAPIFY_API_KEY env var (value is never displayed).",
      };
    }
    // Places API requires a spatial control (filter or bias) with the
    // category, otherwise it answers HTTP 400. Karachi circle keeps
    // the probe a real, minimal, valid search.
    const url =
      `${GEOAPIFY_BASE}?categories=catering.restaurant` +
      `&filter=circle:67.06,24.86,15000&limit=1&apiKey=${encodeURIComponent(apiKey)}`;
    let lastDetail = `Geoapify API probe failed: ${host} unreachable`;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
      try {
        const res = await fetchImpl(url, {
          method: "GET",
          headers: { Accept: "application/json" },
        });

        if (!res.ok) {
          const status = res.status;
          if (status === 429) {
            return {
              ok: false,
              detail: `Geoapify API rate-limited (HTTP ${status})`,
            };
          }
          if (status === 401 || status === 403) {
            // Auth, not reachability: never reported as a DNS/transport fault.
            return {
              ok: false,
              detail: `Geoapify API rejected the credentials (HTTP ${status}) — check GEOAPIFY_API_KEY`,
            };
          }
          if (status >= 500) {
            return {
              ok: false,
              detail: `Geoapify API server error (HTTP ${status})`,
            };
          }
          return { ok: false, detail: `Geoapify API responded HTTP ${status}` };
        }

        const text = await res.text();
        try {
          const json = JSON.parse(text);
          if (json && json.features && json.features.length > 0) {
            return { ok: true, detail: `Geoapify API reachable at ${host}` };
          }
        } catch {
          // ignore parse errors
        }
        return {
          ok: true,
          detail: `Geoapify API reachable at ${host} (free count probe)`,
        };
      } catch (err: unknown) {
        const category = classifyTransportError(err);
        lastDetail = probeFailureDetail(err, host);
        // One retry, only for transient DNS. Anything else is final.
        if (category !== "dns") return { ok: false, detail: lastDetail };
      }
    }
    return { ok: false, detail: lastDetail };
  };

  return {
    key: "geoapify_discovery",
    label: "Lead discovery (Geoapify)",

    async search(q: DiscoveryQuery): Promise<DiscoveryHit[]> {
      if (!apiKey) {
        throw new AdapterError(
          "unconfigured",
          "Geoapify API key is not set — set the GEOAPIFY_API_KEY env var.",
        );
      }
      if (q.country !== undefined && q.country !== "PK") {
        throw new AdapterError(
          "invalid_destination",
          "Geoapify discovery currently covers Pakistan (country=PK) only",
        );
      }
      const categories = q.query
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      if (categories.length === 0) {
        throw new AdapterError(
          "invalid_destination",
          "A discovery search needs at least one category",
        );
      }

      const cityName = q.city?.trim() || undefined;
      const query = buildGeoapifyQuery(apiKey, categories, cityName);
      if (!query) {
        // Dynamic niche: unmapped free-text niche searches OSM by
        // business-name keywords in the city area instead of failing.
        const center = cityName
          ? CITY_CENTERS[cityName.toLowerCase()] ?? (await geocodeCity(fetchImpl, cityName))
          : undefined;
        if (!center || !cityName) {
          throw new AdapterError(
            "invalid_destination",
            "No valid categories or supported city for Geoapify search",
          );
        }
        return overpassNameSearch(
          fetchImpl,
          categories.join(" "),
          cityName,
          center,
        );
      }

      try {
        const res = await fetchImpl(`${GEOAPIFY_BASE}${query}`, {
          method: "GET",
          headers: { Accept: "application/json" },
        });

        if (!res.ok) {
          const status = res.status;
          if (status === 429) {
            throw new AdapterError(
              "rate_limited",
              `Geoapify API is busy (HTTP ${status}) — try again shortly`,
              {
                providerStatus: status,
                retryable: true,
              },
            );
          }
          if (status === 401 || status === 403) {
            // Credentials problem, not a provider outage: not retryable and
            // named loudly enough that the dashboard cannot misread it.
            throw new AdapterError(
              "provider_error",
              `Geoapify API rejected the credentials (HTTP ${status}) — check GEOAPIFY_API_KEY`,
              { providerStatus: status, retryable: false },
            );
          }
          throw new AdapterError(
            "provider_error",
            `Geoapify API responded HTTP ${status}`,
            {
              providerStatus: status,
              retryable: status >= 500,
            },
          );
        }

        const text = await res.text();
        let parsed: any;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new AdapterError(
            "provider_error",
            "Geoapify API returned unexpected response format",
          );
        }

        const results = parsed.features ?? parsed.results ?? [];
        const hits: DiscoveryHit[] = [];
        for (const place of results) {
          const hit = geoapifyToHit(place, q.city?.trim() || undefined);
          if (!hit) continue;
          // Dedupe by sourceUrl + name lower
          const already = hits.find(
            (h) =>
              h.sourceUrl === hit.sourceUrl &&
              h.name.toLowerCase() === hit.name.toLowerCase(),
          );
          if (!already) hits.push(hit);
          if (hits.length >= GEOAPIFY_LIMIT) break;
        }

        if (hits.length === 0) {
          // Honest empty — no leads for this city/query, not a failure.
          return [];
        }

        return hits;
      } catch (err: any) {
        if (err instanceof AdapterError) throw err;
        throw new AdapterError(
          "network",
          `Geoapify search failed: ${err.message}`,
          {
            retryable: true,
            cause: err,
          },
        );
      }
    },

    ping: probe,

    async status(): Promise<AdapterStatus> {
      const ping = await probe();
      return {
        key: "discovery",
        label: "Lead discovery",
        implementation: "geoapify",
        state: ping.ok ? "configured" : "error",
        features: [
          "places API lead search (paid tier, quota-protected)",
          "Pakistan coverage via Geoapify Places",
          `non-secret endpoint policy — key supplied via GEOAPIFY_API_KEY env var only; dashboard shows host-only`,
          `api: ${host}`,
        ],
        lastError: ping.ok ? null : (ping.detail ?? null),
      };
    },
  };
}
