-- 016_sales_remarks.sql
ALTER TABLE businesses ADD COLUMN sales_status TEXT;
ALTER TABLE businesses ADD COLUMN sales_remarks TEXT;
ALTER TABLE businesses ADD COLUMN sales_updated_at TEXT;
CREATE INDEX idx_businesses_sales_status ON businesses(sales_status);
