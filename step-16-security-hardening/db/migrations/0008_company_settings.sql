-- Step 7, prompt 5: per-company settings, scoped and cached the same way
-- every other business table is. Applied to the shared branch and to every
-- dedicated tenant database (scripts/migrate.ts), so get_company_settings
-- and update_company_settings never need to know which tier they're on.
CREATE TABLE IF NOT EXISTS company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD',
  fiscal_year_start TEXT NOT NULL DEFAULT '01-01', -- MM-DD
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON company_settings TO app_user;
