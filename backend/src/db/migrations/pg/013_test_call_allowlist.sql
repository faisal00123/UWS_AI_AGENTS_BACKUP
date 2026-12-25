-- 013_test_call_allowlist.sql (PostgreSQL)
-- Owner-managed allowlist of phone numbers the go-live TEST CALL may dial.
--
-- A test call is the one dial that is not aimed at a prospect, so it carries
-- its own extra restriction on top of the outreach guard: the lead's stored
-- number must appear here before anything is dialled. Rows are appended and
-- removed explicitly by the owner (audited); nothing ever writes this table
-- implicitly.
--
-- Identical semantics to the SQLite original: TEXT primary key, UNIQUE
-- phone_e164 (the uniqueness is what stops two rows racing to authorise the
-- same number).
CREATE TABLE IF NOT EXISTS test_call_allowlist (
  id          TEXT PRIMARY KEY,
  phone_e164  TEXT NOT NULL UNIQUE,
  label       TEXT,
  created_by  TEXT,
  created_at  TEXT NOT NULL
);
