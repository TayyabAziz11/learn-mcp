-- Stockroom Inventory, a fresh Neon project: the least-privilege role the
-- deployed Worker connects as (through Hyperdrive).
--
-- NOBYPASSRLS, and created by plain SQL through the owner's connection,
-- because a role made in the Neon console inherits neon_superuser, which
-- bypasses row-level security (book lesson 19.10).
--
-- No password here. Steps 6 to 20 wrote app_user's password into this
-- migration, so it was committed; this one is set by scripts/migrate.ts
-- from APP_USER_PASSWORD in the git-ignored .dev.vars after every run.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user WITH LOGIN NOBYPASSRLS;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE neondb TO app_user;
GRANT USAGE ON SCHEMA public TO app_user;

-- Every later table gets the same grants without a GRANT of its own. No
-- TRUNCATE ever: TRUNCATE ignores row-level security.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_user;
