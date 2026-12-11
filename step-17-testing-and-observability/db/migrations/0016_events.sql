-- Step 15: the events outbox (src/events.ts). One row per domain event
-- (order.created, sales.threshold_reached), written inside the same
-- transaction as the business write that caused it — the transactional
-- outbox pattern this step's README asks for: a rolled-back order can
-- never leave an event behind, and a committed order can never silently
-- lose one, because both the order and its event live or die in the same
-- COMMIT/ROLLBACK. Delivery (the queue consumer in src/index.ts) reads
-- this table afterward and marks delivered_at once it has tried every
-- subscriber; list_recent_events (the fallback for clients that don't
-- speak the Events extension yet) reads it directly and never needs
-- delivered_at to be true.
CREATE TABLE events (
  org_id       TEXT NOT NULL,
  event_id     UUID NOT NULL DEFAULT gen_random_uuid(),
  type         TEXT NOT NULL CHECK (type IN ('order.created', 'sales.threshold_reached')),
  payload      JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, event_id)
);

-- list_recent_events and the monthly threshold dedupe check (src/events.ts)
-- both filter by org_id and order by created_at, so this index covers
-- both without a sequential scan as the table grows.
CREATE INDEX events_org_created_idx ON events (org_id, created_at DESC);

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON events FROM app_user;
