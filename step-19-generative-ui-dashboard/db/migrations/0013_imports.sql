-- Step 12: bulk_import_orders / get_import_status (src/import.ts).
--
-- imports is one row per import: who started it, how many rows it has,
-- and whether it's still processing, finished, or was refused outright
-- (the caller lost membership or admin role between the tool call and the
-- consumer running). import_rows is one row per CSV row, keyed by
-- (org_id, import_id, row_number) and upserted on every attempt — a
-- retried queue message writes the same row again with the same outcome
-- instead of double-counting, which is what lets get_import_status compute
-- "rows done" and "rows failed" by counting this table directly rather
-- than trusting a running total that a redelivered message could bump
-- twice (this step's practice question 1).
CREATE TABLE imports (
  org_id             TEXT NOT NULL,
  import_id          UUID NOT NULL DEFAULT gen_random_uuid(),
  started_by_user_id TEXT NOT NULL,
  total_rows         INTEGER NOT NULL CHECK (total_rows > 0),
  status             TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'done', 'refused')),
  refused_reason      TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at        TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id     TEXT NOT NULL,
  import_id  UUID NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number > 0),
  status     TEXT NOT NULL CHECK (status IN ('done', 'failed')),
  reason     TEXT,
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON imports, import_rows FROM app_user;
