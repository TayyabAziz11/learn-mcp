-- The tenant router's one source of truth for which database a company's
-- queries reach. Lives only in the shared ("control plane") database that
-- every request's tenant router queries first, by org_id, before it knows
-- which tier the caller is on — never in a dedicated enterprise tenant's
-- own database, which has no need to route anywhere else.
--
-- No row-level security here: this table holds no business data, only
-- routing metadata (which tier, which Hyperdrive binding), and a lookup by
-- a single org_id (always a parameter, never string-built — see
-- tenant-router.ts) can't leak another company's row. Setting
-- app.tenant_id before this table could even be queried would be circular:
-- the tenant_id is exactly what this table's lookup produces the tier for.
CREATE TABLE tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  -- The name of this tenant's own Hyperdrive binding on env, e.g.
  -- "HYPERDRIVE_ENTERPRISE". NULL for a shared-tier company, which always
  -- uses the HYPERDRIVE binding every other shared-tier company does.
  database_binding_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT dedicated_tenants_need_a_binding
    CHECK (tier = 'shared' OR database_binding_name IS NOT NULL)
);

-- Every company that has ever connected is 'shared' by default — nobody
-- is dedicated until this migration (or an admin) says otherwise.
INSERT INTO tenants (org_id, tier, database_binding_name)
SELECT DISTINCT org_id, 'shared', NULL FROM customers
ON CONFLICT (org_id) DO NOTHING;
