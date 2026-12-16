-- Step 14: extends sales_reports (0014_sales_reports.sql) so the same
-- Workflow run can back the MCP Tasks extension (src/tasks.ts), not just
-- the step 13 fallback tools.
--
-- end_year: when set and greater than year, the report spans year..end_year
-- (inclusive) rather than a single calendar year. A multi-year run is big
-- enough to need the user's confirmation before it reads any orders (the
-- new 'waiting_confirmation' status below), which single-year runs skip.
--
-- progress_message / updated_at: let tasks/get (and get_report_status)
-- show a human-readable statusMessage and a real lastUpdatedAt instead of
-- only the coarse status enum. updated_at is set by every query in
-- sales-report-queries.ts that changes a row, including the existing
-- refuseReport/publishReport/saveReportSummary from step 13.
--
-- 'waiting_confirmation' and 'cancelled' are new statuses: the former is
-- the multi-year size gate (mapped to the task status "input_required"),
-- the latter is what a declined confirmation, an expired confirmation
-- wait, or an explicit tasks/cancel ends in (mapped to the task status
-- "cancelled" — distinct from "refused", which stays what a role check
-- failing at publish time, or an expired approval wait, ends in).
ALTER TABLE sales_reports
  ADD COLUMN end_year INTEGER,
  ADD COLUMN progress_message TEXT,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'waiting_confirmation', 'waiting_approval', 'published', 'refused', 'cancelled', 'failed'));
