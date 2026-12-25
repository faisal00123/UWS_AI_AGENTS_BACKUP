-- 015_apify_runs.sql (PostgreSQL)
-- Apify lead-discovery run ledger (Step 1: endpoint + caps, no Apify call yet).
--
-- Identical semantics to the SQLite original; only REAL -> DOUBLE PRECISION
-- (SQLite REAL is an 8-byte IEEE double), matching pg/002_leads.sql.
-- One row per discovery request; written BEFORE any scraper runs so daily
-- caps (google_maps 10, linkedin 5, website 20) and the monthly free-tier
-- budget cap ($4.50) are enforced from this table alone. 'blocked' runs
-- never start; 'not_connected' runs spend nothing and consume no cap.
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
  estimated_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  actual_cost_usd    DOUBLE PRECISION,
  error              TEXT,
  created_by         TEXT,
  created_at         TEXT NOT NULL,
  finished_at        TEXT
);
CREATE INDEX idx_apify_runs_scraper_time ON apify_runs(scraper, created_at);
CREATE INDEX idx_apify_runs_status_time ON apify_runs(status, created_at);
