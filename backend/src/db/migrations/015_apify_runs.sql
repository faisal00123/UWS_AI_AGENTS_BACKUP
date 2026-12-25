-- 015_apify_runs.sql
-- Apify lead-discovery run ledger (Step 1: endpoint + caps, no Apify call yet).
--
-- One row per discovery request from the Leads page (scraper + city + niche
-- + limit). The row is written BEFORE any scraper runs, so the daily caps
-- (google_maps 10, linkedin 5, website 20) and the monthly free-tier budget
-- cap ($4.50 of Apify's $5 free credit) are enforced from this table alone:
-- a run that would break a cap is recorded as 'blocked' and never starts.
-- 'not_connected' rows are requests made before the Apify adapter/token
-- exists (Step 1/2); they spend nothing and do not consume caps.
-- Operational metadata only: NEVER the Apify token or raw scraper payloads.
CREATE TABLE IF NOT EXISTS apify_runs (
  id                 TEXT PRIMARY KEY,
  scraper            TEXT NOT NULL
                       CHECK (scraper IN ('google_maps','linkedin','website')),
  city               TEXT NOT NULL,
  niche              TEXT NOT NULL,
  requested_limit    INTEGER NOT NULL CHECK (requested_limit >= 1),
  status             TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending','running','completed',
                                         'blocked','not_connected','failed')),
  items_found        INTEGER NOT NULL DEFAULT 0,
  items_qualified    INTEGER NOT NULL DEFAULT 0,
  items_rejected     INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  actual_cost_usd    REAL,
  error              TEXT,
  created_by         TEXT,
  created_at         TEXT NOT NULL,
  finished_at        TEXT
);
CREATE INDEX idx_apify_runs_scraper_time ON apify_runs(scraper, created_at);
CREATE INDEX idx_apify_runs_status_time ON apify_runs(status, created_at);
