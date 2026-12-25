-- 014_email_outreach_status.sql
-- One-click email outreach status on the lead itself: who was emailed,
-- when, and with which template. 'not_sent' leads with an email are the
-- only ones the send button picks; 'sent' is never emailed again.
ALTER TABLE businesses ADD COLUMN email_outreach_status TEXT NOT NULL DEFAULT 'not_sent'
  CHECK (email_outreach_status IN ('not_sent','sent','failed','suppressed'));
ALTER TABLE businesses ADD COLUMN email_sent_at TEXT;
ALTER TABLE businesses ADD COLUMN email_template_key TEXT;
CREATE INDEX idx_businesses_email_outreach
  ON businesses(email_outreach_status) WHERE email IS NOT NULL;
