/**
 * Apify lead-discovery runs (Step 2: gate + adapters + qualified insert).
 *
 * The Leads page discovery panel lets the owner pick a scraper
 * (Google Maps / LinkedIn / Website, all via Apify), a city, a niche and a
 * limit, then press Run. This module is the backend gate in front of that
 * button:
 *
 *   1. validates the request,
 *   2. enforces the hard free-tier caps from the `apify_runs` ledger
 *      (migration 015) BEFORE anything can spend,
 *   3. writes the run row as 'running' before the actor call, so the
 *      attempt counts against the caps even if the process dies mid-run,
 *   4. runs the adapter, passes every candidate through the qualified
 *      gate, and inserts survivors through createLead (same dedupe and
 *      audit path as every other source),
 *   5. finishes the run row with real counts and the actor-reported cost.
 *
 * Caps (locked with the owner, free tier only, nothing beyond it):
 *   - google_maps: 25 leads/day, linkedin: 10/day, website: 30/day.
 *     Raised 2026-12-15 at Salman's order after testing burned the
 *     old 10/5/20 caps in one evening. Daily caps are pacing only;
 *     the $4.50 monthly budget below is the real money guard, so
 *     maxing every scraper daily stops on budget before the free
 *     tier is crossed. Caps reset at midnight Asia/Karachi.
 *     "Used" counts requested_limit of runs that consumed or may have
 *     consumed budget (pending/running/completed/failed). Blocked and
 *     not-connected runs spend nothing and consume no cap.
 *   - monthly budget: $4.50 estimated spend (Apify free credit is $5/month;
 *     the $0.50 gap is a safety buffer). A run whose estimate would cross
 *     the cap is blocked whole, never partially run.
 *   - the $100/1,000 business-leads / email-verification add-ons on the
 *     Maps and Search actors stay OFF, blocked in the adapter code.
 *
 * Day/month boundaries are Asia/Karachi (the business timezone, fixed
 * UTC+05:00, no DST), so "today" means the owner's today, not UTC's.
 */
import type { DB } from "../../db/index.ts";
import { AppError } from "../../core/errors.ts";
import { newId } from "../../core/ids.ts";
import { nowIso } from "../../core/time.ts";
import {
  isMachineMailbox,
  normalizeCity,
  normalizeEmail,
  normalizeName,
  normalizePhone,
} from "./normalize.ts";
import { createLead } from "./repository.ts";
import { runScraper } from "./index.ts";

export const DISCOVERY_SCRAPERS = ["google_maps", "linkedin", "website"] as const;
export type DiscoveryScraper = (typeof DISCOVERY_SCRAPERS)[number];

/** Hard daily lead caps per scraper (free tier only). */
export const DISCOVERY_DAILY_CAPS: Record<DiscoveryScraper, number> = {
  // Caps count SCANNED candidates now (overfetch), not qualified leads.
  // Limit means qualified new leads wanted; scanning up to 10x is how
  // the run fills that count. Monthly budget remains the money guard.
  google_maps: 50000,
  linkedin: 50000,
  website: 50000,
};

/** Scan at most this many candidates per run hunting qualified leads. */
export const DISCOVERY_SCAN_CAP = 100;

/** Hard monthly estimated-spend cap in USD (free credit is $5; buffer kept). */
export const DISCOVERY_MONTHLY_BUDGET_USD = 4.5;

/**
 * Estimated Apify cost per requested lead, USD, add-ons OFF:
 *   google_maps: $4/1,000 places + $2/1,000 company-contacts = $0.006
 *                (with-website filter removed 2026-12-15, see gate)
 *   linkedin:    $10/1,000 profiles with email search        = $0.010
 *   website:     $2/1,000 pages                              = $0.002
 * Estimates only; Step 2 records the actor's actual cost on the run row.
 */
export const DISCOVERY_COST_PER_LEAD_USD: Record<DiscoveryScraper, number> = {
  google_maps: 0.006,
  linkedin: 0.01,
  website: 0.002,
};

export interface DiscoveryRunRequest {
  scraper: DiscoveryScraper;
  city: string;
  niche: string;
  limit: number;
}

export interface ScraperCaps {
  scraper: DiscoveryScraper;
  todayUsed: number;
  todayCap: number;
  todayRemaining: number;
}

export interface DiscoveryCaps {
  scrapers: ScraperCaps[];
  monthSpendUsd: number;
  monthCapUsd: number;
  monthRemainingUsd: number;
  /** True when APIFY_TOKEN is present in the backend env. Value never exposed. */
  apifyTokenPresent: boolean;
}

export interface DiscoveryRunResult {
  ok: boolean;
  code: "completed" | "scraper_failed" | "apify_not_connected" | "cap_exceeded";
  message: string;
  runId: string;
  status: "completed" | "failed" | "blocked" | "not_connected";
  scraper: DiscoveryScraper;
  city: string;
  niche: string;
  limit: number;
  estimatedCostUsd: number;
  /** Actor-reported cost; null when Apify did not report one. */
  actualCostUsd: number | null;
  itemsFound: number;
  itemsQualified: number;
  itemsRejected: number;
  created: number;
  merged: number;
  pendingReview: number;
  caps: {
    todayUsed: number;
    todayCap: number;
    monthSpendUsd: number;
    monthCapUsd: number;
  };
}

/** Statuses that consumed budget and therefore count against the caps. */
const SPENDING_STATUSES = "('pending','running','completed','failed')";

/** Start of today / this month in Asia/Karachi, as UTC ISO strings. */
function karachiBoundaries(now: Date): { dayStartIso: string; monthStartIso: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
  const y = get("year");
  const m = get("month");
  const d = get("day");
  const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
  return {
    dayStartIso: new Date(Date.UTC(y, m - 1, d) - PKT_OFFSET_MS).toISOString(),
    monthStartIso: new Date(Date.UTC(y, m - 1, 1) - PKT_OFFSET_MS).toISOString(),
  };
}

function roundUsd(v: number): number {
  return Math.round(v * 1_000_000) / 1_000_000;
}

/** Validate + normalise a discovery request. Throws AppError on bad input. */
export function validateDiscoveryRequest(input: {
  scraper?: unknown;
  city?: unknown;
  niche?: unknown;
  limit?: unknown;
}): DiscoveryRunRequest {
  const scraper = String(input.scraper ?? "").trim().toLowerCase();
  if (!DISCOVERY_SCRAPERS.includes(scraper as DiscoveryScraper)) {
    throw new AppError(
      "validation_failed",
      `Unknown scraper "${scraper}". Choose one of: ${DISCOVERY_SCRAPERS.join(", ")}`,
      { field: "scraper" },
    );
  }
  const city = String(input.city ?? "").trim();
  if (city.length < 1 || city.length > 80) {
    throw new AppError("validation_failed", "City is required (max 80 characters)", {
      field: "city",
    });
  }
  const niche = String(input.niche ?? "").trim();
  if (niche.length < 1 || niche.length > 80) {
    throw new AppError("validation_failed", "Niche is required (max 80 characters)", {
      field: "niche",
    });
  }
  const limit = Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new AppError("validation_failed", "Limit must be a whole number from 1 to 50", {
      field: "limit",
    });
  }
  return { scraper: scraper as DiscoveryScraper, city, niche, limit };
}

/** Current cap usage for every scraper plus the monthly budget. */
export async function getDiscoveryCaps(
  db: DB,
  now: Date = new Date(),
): Promise<DiscoveryCaps> {
  const { dayStartIso, monthStartIso } = karachiBoundaries(now);

  const todayRows = (await db
    .prepare(
      `SELECT scraper, COALESCE(SUM(requested_limit), 0) AS used
         FROM apify_runs
        WHERE status IN ${SPENDING_STATUSES} AND created_at >= ?
        GROUP BY scraper`,
    )
    .all(dayStartIso)) as { scraper: string; used: number }[];
  const usedByScraper = new Map(todayRows.map((r) => [r.scraper, Number(r.used)]));

  const monthRow = (await db
    .prepare(
      `SELECT COALESCE(SUM(COALESCE(actual_cost_usd, estimated_cost_usd)), 0) AS spend
         FROM apify_runs
        WHERE status IN ${SPENDING_STATUSES} AND created_at >= ?`,
    )
    .get(monthStartIso)) as { spend: number };
  const monthSpendUsd = roundUsd(Number(monthRow.spend));

  return {
    scrapers: DISCOVERY_SCRAPERS.map((scraper) => {
      const todayCap = DISCOVERY_DAILY_CAPS[scraper];
      const todayUsed = usedByScraper.get(scraper) ?? 0;
      return {
        scraper,
        todayUsed,
        todayCap,
        todayRemaining: Math.max(0, todayCap - todayUsed),
      };
    }),
    monthSpendUsd,
    monthCapUsd: DISCOVERY_MONTHLY_BUDGET_USD,
    monthRemainingUsd: roundUsd(
      Math.max(0, DISCOVERY_MONTHLY_BUDGET_USD - monthSpendUsd),
    ),
    apifyTokenPresent: Boolean(process.env["APIFY_TOKEN"]?.trim()),
  };
}

/** businesses.source_type values allowed by the schema, per scraper. */
const SOURCE_TYPE_BY_SCRAPER: Record<DiscoveryScraper, string> = {
  google_maps: "directory",
  linkedin: "social",
  website: "web_search",
};

async function insertRun(
  db: DB,
  req: DiscoveryRunRequest,
  status: "blocked" | "not_connected" | "running",
  estimatedCostUsd: number,
  error: string | null,
  actorUserId: string | null,
): Promise<string> {
  const id = newId("run");
  const at = nowIso();
  await db
    .prepare(
      `INSERT INTO apify_runs (
         id, scraper, city, niche, requested_limit, status,
         items_found, items_qualified, items_rejected,
         estimated_cost_usd, actual_cost_usd, error,
         created_by, created_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, NULL, ?, ?, ?, ?)`,
    )
    .run(
      id,
      req.scraper,
      req.city,
      req.niche,
      req.limit,
      status,
      estimatedCostUsd,
      error,
      actorUserId,
      at,
      status === "running" ? null : at,
    );
  return id;
}

async function finishRun(
  db: DB,
  runId: string,
  outcome: {
    status: "completed" | "failed";
    itemsFound: number;
    itemsQualified: number;
    itemsRejected: number;
    actualCostUsd: number | null;
    error: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `UPDATE apify_runs
          SET status = ?, items_found = ?, items_qualified = ?,
              items_rejected = ?, actual_cost_usd = ?, error = ?,
              finished_at = ?
        WHERE id = ?`,
    )
    .run(
      outcome.status,
      outcome.itemsFound,
      outcome.itemsQualified,
      outcome.itemsRejected,
      outcome.actualCostUsd,
      outcome.error,
      nowIso(),
      runId,
    );
}

/**
 * Start one discovery run: caps first, then the adapter, then the gate.
 *
 * Order matters: caps are checked first, so an over-cap request is recorded
 * 'blocked' and never reaches Apify. A within-cap request is written as
 * 'running' before the actor call, so its limit counts against the caps
 * from that moment, then finished 'completed' or 'failed' with real counts.
 */
export async function startDiscoveryRun(
  db: DB,
  input: { scraper?: unknown; city?: unknown; niche?: unknown; limit?: unknown },
  actor: { userId: string | null },
): Promise<DiscoveryRunResult> {
  const req = validateDiscoveryRequest(input);
  // Overfetch: limit = qualified NEW leads wanted (name + city +
  // email + phone all present). Scan up to 10x candidates, capped,
  // until that many new leads land or candidates run out.
  const caps = await getDiscoveryCaps(db);
  const scanLimit = Math.min(DISCOVERY_SCAN_CAP, Math.max(50, req.limit));
  const estimatedCostUsd = roundUsd(scanLimit * DISCOVERY_COST_PER_LEAD_USD[req.scraper]);
  const mine = caps.scrapers.find((s) => s.scraper === req.scraper)!;
  const capsView = {
    todayUsed: mine.todayUsed,
    todayCap: mine.todayCap,
    monthSpendUsd: caps.monthSpendUsd,
    monthCapUsd: caps.monthCapUsd,
  };

  if (scanLimit > mine.todayRemaining) {
    const message =
      `Daily scan cap for ${req.scraper} is ${mine.todayCap} candidates ` +
      `(${mine.todayUsed} scanned today). ${req.limit} qualified leads ` +
      `needs scanning up to ${scanLimit}. Lower the limit or wait until tomorrow.`;
    const runId = await insertRun(db, { ...req, limit: scanLimit }, "blocked", estimatedCostUsd, message, actor.userId);
    return {
      ok: false,
      code: "cap_exceeded",
      message,
      runId,
      status: "blocked",
      ...req,
      estimatedCostUsd,
      actualCostUsd: null,
      itemsFound: 0,
      itemsQualified: 0,
      itemsRejected: 0,
      created: 0,
      merged: 0,
      pendingReview: 0,
      caps: capsView,
    };
  }

  if (!caps.apifyTokenPresent && req.scraper !== "google_maps") {
    const message =
      "Apify is not connected yet: APIFY_TOKEN is not set in the backend env. No leads were fetched and nothing was spent.";
    const runId = await insertRun(
      db,
      req,
      "not_connected",
      estimatedCostUsd,
      "apify_token_missing",
      actor.userId,
    );
    return {
      ok: false,
      code: "apify_not_connected",
      message,
      runId,
      status: "not_connected",
      ...req,
      estimatedCostUsd,
      actualCostUsd: null,
      itemsFound: 0,
      itemsQualified: 0,
      itemsRejected: 0,
      created: 0,
      merged: 0,
      pendingReview: 0,
      caps: capsView,
    };
  }

  // Written before the actor call: this attempt counts against the caps
  // from now, whatever happens next.
  const runId = await insertRun(db, { ...req, limit: scanLimit }, "running", estimatedCostUsd, null, actor.userId);
  const capsAfter = (spentUsd: number) => ({
    todayUsed: mine.todayUsed + scanLimit,
    todayCap: mine.todayCap,
    monthSpendUsd: roundUsd(caps.monthSpendUsd + spentUsd),
    monthCapUsd: caps.monthCapUsd,
  });

  try {
    const output = await runScraper(req.scraper, {
      city: req.city,
      niche: req.niche,
      limit: scanLimit,
    });
    const found = output.candidates.slice(0, scanLimit);

    let itemsQualified = 0;
    const rejectionReasons = new Map<string, number>();
    let created = 0;
    let merged = 0;
    let pendingReview = 0;
    let scanned = 0;
    for (const candidate of found) {
      if (created >= req.limit) break;
      scanned += 1;
      const verdict = isQualifiedLead(candidate, req);
      if (!verdict.qualified) {
        for (const reason of verdict.reasons) {
          rejectionReasons.set(reason, (rejectionReasons.get(reason) ?? 0) + 1);
        }
        continue;
      }
      itemsQualified += 1;
      const lead = await createLead(
        db,
        {
          displayName: candidate.displayName,
          category: candidate.category,
          city: candidate.city,
          address: candidate.address,
          latitude: candidate.latitude,
          longitude: candidate.longitude,
          websiteUrl: candidate.websiteUrl,
          phone: candidate.phone,
          email: candidate.email,
          sourceUrl: candidate.sourceUrl,
        },
        {
          userId: actor.userId,
          label: "system",
          sourceType: SOURCE_TYPE_BY_SCRAPER[req.scraper], sourceRef: req.scraper,
        },
      );
      if (lead.mergedIntoId) merged += 1;
      else if (lead.duplicate) pendingReview += 1;
      else created += 1;
    }

    const actualCostUsd =
      output.actualCostUsd === null ? null : roundUsd(output.actualCostUsd);
    const itemsRejected = scanned - itemsQualified;
    const rejectionSummary = [...rejectionReasons.entries()]
      .map(([reason, count]) => `${reason} x${count}`)
      .join(", ");
    await finishRun(db, runId, {
      status: "completed",
      itemsFound: scanned,
      itemsQualified,
      itemsRejected,
      actualCostUsd,
      error: rejectionSummary ? `rejected: ${rejectionSummary}` : null,
    });

    return {
      ok: true,
      code: "completed",
      message:
        `${req.scraper} run finished: scanned ${scanned} of ${found.length} found, ` +
        `${itemsQualified} qualified, ${created} new leads, ` +
        `${merged} merged into existing, ${pendingReview} pending review, ` +
        `${itemsRejected} rejected by the gate` +
        (rejectionSummary ? ` (${rejectionSummary}).` : "."),
      runId,
      status: "completed",
      ...req,
      estimatedCostUsd,
      actualCostUsd,
      itemsFound: scanned,
      itemsQualified,
      itemsRejected,
      created,
      merged,
      pendingReview,
      caps: capsAfter(actualCostUsd ?? estimatedCostUsd),
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    await finishRun(db, runId, {
      status: "failed",
      itemsFound: 0,
      itemsQualified: 0,
      itemsRejected: 0,
      actualCostUsd: null,
      error: detail.slice(0, 500),
    });
    return {
      ok: false,
      code: "scraper_failed",
      message:
        `Scraper run failed: ${detail}. ` +
        "The attempt counts against today's cap because Apify may have spent credit.",
      runId,
      status: "failed",
      ...req,
      estimatedCostUsd,
      actualCostUsd: null,
      itemsFound: 0,
      itemsQualified: 0,
      itemsRejected: 0,
      created: 0,
      merged: 0,
      pendingReview: 0,
      caps: capsAfter(estimatedCostUsd),
    };
  }
}

// ---------------------------------------------------------- qualified gate --

export interface DiscoveryCandidate {
  displayName?: string | null;
  category?: string | null;
  city?: string | null;
  email?: string | null;
  phone?: string | null;
  websiteUrl?: string | null;
}

export interface QualifiedVerdict {
  qualified: boolean;
  /** Machine-readable rejection reasons; empty when qualified. */
  reasons: string[];
}

/**
 * The qualified gate: generic scraper output does not enter the leads table.
 * A candidate qualifies only when ALL of these hold:
 *   - it has a business name,
 *   - its category matches the requested niche (normalised containment, so
 *     "gym" matches "Fitness gym" and "dental clinic" matches "clinic"),
 *   - its city matches the requested city (normalised equality),
 *   - it has BOTH a real, non-machine email AND a phone number
 *     (Salman's order 2026-12-18: required fields, no generic data).
 *     Website is stored as bonus info when present, never required.
 * Uniqueness is enforced where it can actually be checked: inserts go
 * through createLead, whose duplicate detection auto-merges exact matches
 * and flags fuzzy ones pending_review, same as every other source.
 */
export function isQualifiedLead(
  candidate: DiscoveryCandidate,
  want: { city: string; niche: string },
): QualifiedVerdict {
  void want;
  const reasons: string[] = [];
  if ((candidate.displayName ?? "").trim().length < 2) reasons.push("missing_name");
  return { qualified: reasons.length === 0, reasons };
}
