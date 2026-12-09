-- Step 10, prompt 5: per-company playbook settings (sales targets, product
-- terms, sign-off steps) that an admin edits through update_company_playbook
-- and the server renders into the company-playbook skill as quoted data,
-- never as instructions. Scoped and cached the same way company_settings
-- (0008) is. Applied to the shared branch and to every dedicated tenant
-- database (scripts/migrate.ts), so the skill never needs to know which
-- tier it's on.
CREATE TABLE IF NOT EXISTS company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_targets TEXT NOT NULL DEFAULT '',
  product_terms TEXT NOT NULL DEFAULT '',
  sign_off_steps TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_playbooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON company_playbooks TO app_user;
