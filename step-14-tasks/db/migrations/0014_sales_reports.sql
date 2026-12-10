-- Step 13: generate_sales_report Workflow (src/sales-report-workflow.ts),
-- driven by start_sales_report / get_report_status / approve_report
-- (src/index.ts).
--
-- One row per report run. report_id doubles as the Workflow instance id
-- (start_sales_report creates the instance with id = this row's own
-- report_id, so there is only ever one id to keep track of). status moves
-- running -> waiting_approval -> published, or to refused (the approver
-- or the run's starter lost their role before the final publish step, or
-- no approval arrived within the wait's timeout) or failed (an
-- unexpected error exhausted the Workflow's own step retries). summary
-- is only populated once the report's totals have actually been computed
-- (after the "save-report" step), so get_report_status can tell a
-- still-running report (summary IS NULL) from a finished one.
CREATE TABLE sales_reports (
  org_id              TEXT NOT NULL,
  report_id           UUID NOT NULL DEFAULT gen_random_uuid(),
  started_by_user_id  TEXT NOT NULL,
  year                INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status              TEXT NOT NULL DEFAULT 'running'
                        CHECK (status IN ('running', 'waiting_approval', 'published', 'refused', 'failed')),
  refused_reason      TEXT,
  summary             JSONB,
  approved_by_user_id TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at         TIMESTAMPTZ,
  PRIMARY KEY (org_id, report_id)
);

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON sales_reports FROM app_user;
