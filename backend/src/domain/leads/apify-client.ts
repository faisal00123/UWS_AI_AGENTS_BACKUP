/**
 * One shared ApifyClient for all discovery adapters.
 *
 * Lazy on purpose: the first draft threw at import time when APIFY_TOKEN
 * was missing, which would crash the whole backend on boot and break the
 * Step 1 design where the caps endpoint honestly reports
 * apifyTokenPresent: false. The token is read when a run actually starts,
 * never at module load, and its value is never logged or returned.
 */
import { ApifyClient } from "apify-client";

let client: ApifyClient | null = null;

export function getApifyClient(): ApifyClient {
  const token = process.env["APIFY_TOKEN"]?.trim();
  if (!token) {
    throw new Error(
      "APIFY_TOKEN is not set in the backend env. Add it to backend/.env and restart.",
    );
  }
  if (!client) client = new ApifyClient({ token });
  return client;
}

/** Actor-reported run cost in USD, or null when Apify does not report it. */
export function runCostUsd(run: { usageTotalUsd?: unknown }): number | null {
  const value = run.usageTotalUsd;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
