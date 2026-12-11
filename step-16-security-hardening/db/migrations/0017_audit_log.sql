-- Step 16, prompt 6: "an audit log of tool calls (user, tool, time,
-- result, never secrets or full personal data)". One row per completed
-- tools/call request, written centrally in src/index.ts's fetch handler
-- (not by each tool) so no new tool can forget to log itself.
--
-- Deliberately minimal columns: org_id and user_id are IDs the caller never
-- chose and that mean nothing without a lookup, never an email or display
-- name; tool_name and result say what happened, never the call's own
-- arguments (which could themselves carry a customer name or similar free
-- text) or its output; created_at is the database's own clock
-- (DEFAULT now()), never a value the request supplies.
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

-- An audit trail that could be wiped by the thing it's meant to be
-- evidence about isn't much of an audit trail: app_user (the role every
-- deployed tool call connects as) can INSERT and SELECT but never DELETE,
-- UPDATE or TRUNCATE this table. Nothing in this codebase ever needs to.
REVOKE DELETE, UPDATE, TRUNCATE ON audit_log FROM app_user;
