-- Step 6: a least-privilege connector role for the deployed Worker.
--
-- The Worker must never hold a role that can bypass row-level security
-- (lesson 19.9/19.10) — RLS policies (added in a later migration) are
-- useless if the connecting role has BYPASSRLS, which every role created
-- through the Neon console or API inherits from neon_superuser. Creating
-- this role here, by plain SQL through the project owner's connection, is
-- the only way to get a role that is NOT a member of neon_superuser.
--
-- No TRUNCATE grant: TRUNCATE is not subject to row-level security at all
-- (lesson 19.10), so a role that could run it could always wipe another
-- tenant's rows regardless of any policy.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user WITH LOGIN PASSWORD 'PkdDwF-k-LwknIm5iY6E2k0ZrxNTZRgl' NOBYPASSRLS;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE neondb TO app_user;
GRANT USAGE ON SCHEMA public TO app_user;
GRANT USAGE ON SCHEMA staging TO app_user;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
GRANT SELECT ON ALL TABLES IN SCHEMA staging TO app_user;

-- Covers any table a later migration adds, without a further GRANT.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;

-- Sequences back the normalized tables' serial primary keys; INSERT needs
-- USAGE on each one to advance it.
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_user;
