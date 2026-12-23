-- The two company-wide tables every Stockroom Inventory company has from
-- its first request: its settings and its audit log. The business tables
-- (products, suppliers, stock movements, purchase orders) come in 0003.
--
-- Every table carries org_id and forces row-level security: USING and
-- WITH CHECK on app.tenant_id, which src/db.ts sets per transaction.
-- FORCE because migrations run as the table owner, whom ENABLE alone
-- would exempt.

CREATE TABLE company_settings (
  org_id                  TEXT PRIMARY KEY,
  currency                TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  -- Purchase orders with a total above this need a manager's approval.
  approval_threshold      NUMERIC(12, 2) NOT NULL DEFAULT 500 CHECK (approval_threshold >= 0),
  reminder_interval_hours INTEGER NOT NULL DEFAULT 24 CHECK (reminder_interval_hours BETWEEN 1 AND 168),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- One row per tool call (written centrally in src/index.ts's fetch
-- handler) and per Workflow decision. IDs and outcomes only: never a
-- call's arguments, output, an email or a name.
CREATE TABLE audit_log (
  org_id     TEXT NOT NULL,
  id         BIGINT GENERATED ALWAYS AS IDENTITY,
  user_id    TEXT NOT NULL,
  tool_name  TEXT NOT NULL,
  result     TEXT NOT NULL CHECK (result IN ('ok', 'error', 'unknown')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX audit_log_org_created_idx ON audit_log (org_id, created_at DESC);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- An audit trail the audited role could rewrite proves nothing.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM app_user;
REVOKE TRUNCATE ON company_settings FROM app_user;
