-- Step 20, build prompts 2 and 3: plans, each company's plan, the Stripe
-- Checkout sessions this server created, and the Stripe events it has
-- already processed.
--
-- Billing is control-plane data, like the tenants table (0007): it lives in
-- the shared database only, never in a dedicated enterprise database, so
-- the webhook (which arrives before anyone knows the company) always knows
-- where to look. src/tenant-router.ts's forBilling opens these tables with
-- app.tenant_id set, the same way forTenant does for business tables.

-- The plan catalogue. No company data, so no row-level security: every
-- company reads the same three rows. Limits are per calendar month (UTC),
-- except max_members. stripe_lookup_key names the Stripe price (created by
-- scripts/stripe-setup.ts), so no Stripe price ID is ever stored in code.
CREATE TABLE plans (
  plan_id            TEXT PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  name               TEXT NOT NULL,
  price_cents        INTEGER NOT NULL CHECK (price_cents >= 0),
  monthly_calls      INTEGER NOT NULL CHECK (monthly_calls > 0),
  monthly_ai_calls   INTEGER NOT NULL CHECK (monthly_ai_calls > 0),
  monthly_reports    INTEGER NOT NULL CHECK (monthly_reports > 0),
  monthly_import_rows INTEGER NOT NULL CHECK (monthly_import_rows > 0),
  max_members        INTEGER NOT NULL CHECK (max_members > 0),
  stripe_lookup_key  TEXT UNIQUE,
  CONSTRAINT paid_plans_have_a_price CHECK ((price_cents = 0) = (stripe_lookup_key IS NULL))
);

INSERT INTO plans VALUES
  ('free', 'Free', 0,    300,   30,   1,   200,    2,  NULL),
  ('pro',  'Pro',  2900, 5000,  1000, 20,  10000,  5,  'stockroom_pro_monthly'),
  ('team', 'Team', 9900, 25000, 5000, 100, 100000, 25, 'stockroom_team_monthly');

GRANT SELECT ON plans TO app_user;

-- One row per company that has ever started a checkout. A company with no
-- row is on the Free plan. Only the webhook (src/billing/webhook.ts) changes
-- plan_id and status, and only from Stripe's signed events.
CREATE TABLE company_plans (
  org_id                 TEXT PRIMARY KEY,
  plan_id                TEXT NOT NULL DEFAULT 'free' REFERENCES plans (plan_id),
  status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer_id     TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  -- The `created` time of the newest Stripe event applied. An event older
  -- than this is ignored, so a late, out-of-order delivery can't undo a
  -- newer change.
  last_event_at          TIMESTAMPTZ,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_plans
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON company_plans TO app_user;

-- Every Checkout session this server created, recorded against the company
-- of the signed-in admin who started it, before the browser goes to Stripe.
-- When checkout.session.completed arrives, this row (not the event's
-- metadata or client_reference_id) says which company paid and for which
-- plan.
CREATE TABLE checkout_sessions (
  session_id   TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  plan_id      TEXT NOT NULL REFERENCES plans (plan_id) CHECK (plan_id <> 'free'),
  created_by   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX checkout_sessions_org_idx ON checkout_sessions (org_id, created_at DESC);

ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_sessions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON checkout_sessions TO app_user;

-- Stripe event IDs already processed. Stripe delivers at least once, so the
-- webhook inserts the ID first and stops if it was already there. Holds no
-- company data (an event ID and a time), so no row-level security.
CREATE TABLE stripe_events (
  event_id    TEXT PRIMARY KEY,
  event_type  TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON stripe_events TO app_user;

-- The narrow lookup the webhook needs. A webhook comes with no signed-in
-- user, so forced row-level security hides every row above from it. So the
-- Stripe IDs that point to a company (a Checkout session this server
-- created, and the Stripe customer it created for the company) are also
-- written to stripe_routes, which app_user can't read or write directly at
-- all: only through the two functions below.
CREATE TABLE stripe_routes (
  stripe_id  TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('checkout_session', 'customer')),
  org_id     TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
REVOKE ALL ON stripe_routes FROM PUBLIC;

-- Records a route for the company that is the current tenant, never for one
-- the caller names: org_id comes from app.tenant_id, which only
-- src/db.ts sets, from the verified caller. Runs as the owner (SECURITY
-- DEFINER) because app_user has no rights on the table. search_path is
-- pinned so a caller can't swap in its own tables.
CREATE FUNCTION billing_record_route(p_kind TEXT, p_stripe_id TEXT)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_org TEXT := current_setting('app.tenant_id', true);
BEGIN
  IF v_org IS NULL OR v_org = '' THEN
    RAISE EXCEPTION 'billing_record_route needs app.tenant_id to be set';
  END IF;
  INSERT INTO stripe_routes (stripe_id, kind, org_id) VALUES (p_stripe_id, p_kind, v_org)
  ON CONFLICT (stripe_id) DO NOTHING;
END
$$;

-- Takes one Stripe ID and its kind and returns only the company it belongs
-- to: no other column, no list, NULL for an unknown ID. The webhook then
-- sets that company as the tenant and changes the plan under row-level
-- security like any other write.
CREATE FUNCTION billing_org_for(p_kind TEXT, p_stripe_id TEXT)
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT org_id FROM stripe_routes WHERE stripe_id = p_stripe_id AND kind = p_kind
$$;

REVOKE ALL ON FUNCTION billing_record_route(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_org_for(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_record_route(TEXT, TEXT) TO app_user;
GRANT EXECUTE ON FUNCTION billing_org_for(TEXT, TEXT) TO app_user;
