-- Row-level security for every business table. Combined with app_user
-- having NOBYPASSRLS (0005), this means no query the Worker can ever run
-- — however it's written, whatever bugs it has — can see or touch a row
-- outside the tenant set_config('app.tenant_id', ...) names for the
-- current transaction (see forTenant in src/db.ts). This is
-- defense-in-depth: the application layer still scopes every query by
-- org_id itself (lesson 19.10), but RLS is what fails safe if that layer
-- is ever wrong.
--
-- FORCE ROW LEVEL SECURITY matters here specifically because migrations
-- run as the table owner (neondb_owner): ENABLE alone exempts the owner
-- from its own policies, which would make this protection meaningless for
-- any role that is, or is a member of, the owner. app_user already isn't
-- a superuser and doesn't own these tables, so ENABLE alone would already
-- apply to it — FORCE closes the gap for any future role that does.
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON categories
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_items
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- No TRUNCATE for app_user, and no TRUNCATE for the owner either when
-- connecting through this role's grants: TRUNCATE is not subject to row
-- level security at all, so no business table should ever be reachable
-- with it from the Worker's role.
REVOKE TRUNCATE ON categories, products, customers, orders, order_items FROM app_user;
