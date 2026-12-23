// The cross-tenant suite: two companies, and proof that neither can see or
// change the other's data, through the tools and in the database itself.
// A cross-tenant leak fails the step outright (SUBMITTING.md), so every
// table and tool added later gets a case here.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser } from "./test-auth-helpers";
import { openDbClient, withTenantConnection } from "./db";
import { callTool } from "./test-mcp-helpers";
import { createPurchaseOrder } from "./purchase-orders";

describe("app_user: the database facts row-level security depends on", () => {
  it("cannot bypass row-level security", async () => {
    const client = await openDbClient(env.DATABASE_URL);
    try {
      const { rows } = await client.query<{ rolbypassrls: boolean }>("SELECT rolbypassrls FROM pg_roles WHERE rolname = 'app_user'");
      expect(rows[0]?.rolbypassrls).toBe(false);
    } finally {
      await client.end();
    }
  });

  it("cannot TRUNCATE any table (TRUNCATE ignores row-level security)", async () => {
    const client = await openDbClient(env.DATABASE_URL);
    try {
      const { rows } = await client.query(
        "SELECT table_name FROM information_schema.role_table_grants WHERE grantee = 'app_user' AND privilege_type = 'TRUNCATE'",
      );
      expect(rows).toEqual([]);
    } finally {
      await client.end();
    }
  });

  it("every table in public forces row-level security with a tenant_isolation policy (a new table can't be forgotten)", async () => {
    const client = await openDbClient(env.DATABASE_URL);
    try {
      const { rows } = await client.query<{ table: string; enabled: boolean; forced: boolean; policy: string | null }>(
        `SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                (SELECT p.qual FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname
                   AND p.policyname = 'tenant_isolation') AS policy
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'schema_migrations'
         ORDER BY c.relname`,
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect({ table: row.table, enabled: row.enabled, forced: row.forced }).toEqual({ table: row.table, enabled: true, forced: true });
        expect(row.policy, `${row.table} has no tenant_isolation policy`).toContain("app.tenant_id");
      }
    } finally {
      await client.end();
    }
  });
});

/** Two companies, each with a supplier, a product and stock, set up through
 * the tools. They deliberately use the same SKU and supplier name, so a
 * lookup that forgot the company would find the other one's row. */
async function twoStockedCompanies() {
  const companies = [];
  for (const label of ["a", "b"]) {
    const user = await createAuthorizedUser(`iso-inv-${label}-${crypto.randomUUID()}@karachifoods.test`);
    await callTool(user.accessToken, "add_supplier", { name: "Shared Name Supplier" });
    await callTool(user.accessToken, "add_product", { sku: "SAME-SKU", name: `Only in ${label}`, unitCost: 1, supplierName: "Shared Name Supplier" });
    await callTool(user.accessToken, "record_stock_movement", { sku: "SAME-SKU", kind: "receipt", quantity: label === "a" ? 7 : 99 });
    companies.push(user);
  }
  const [a, b] = companies as [(typeof companies)[number], (typeof companies)[number]];
  return { a, b };
}

describe("inventory data matrix: every inventory tool, tried by each company against the other's data", () => {
  it("reads see only the caller's own products, stock, movements and suppliers", async () => {
    const { a, b } = await twoStockedCompanies();
    const stockA = await callTool(a.accessToken, "show_stock");
    expect(stockA.result.structuredContent.rows).toEqual([expect.objectContaining({ name: "Only in a", onHand: 7 })]);
    const productB = await callTool(b.accessToken, "get_product", { sku: "SAME-SKU" });
    expect(productB.result.structuredContent).toMatchObject({ name: "Only in b", onHand: 99 });
    const movesA = await callTool(a.accessToken, "list_stock_movements");
    expect(movesA.result.structuredContent.total).toBe(1);
    expect(movesA.result.structuredContent.rows[0].quantity).toBe(7);
    const suppliersB = await callTool(b.accessToken, "list_suppliers");
    expect(suppliersB.result.structuredContent.suppliers).toHaveLength(1);
    const kpisA = await callTool(a.accessToken, "get_inventory_kpis");
    expect(kpisA.result.structuredContent.stockValue).toBe(7);
  });

  it("writes change only the caller's own rows, even with the same SKU and supplier name", async () => {
    const { a, b } = await twoStockedCompanies();
    await callTool(a.accessToken, "record_stock_movement", { sku: "SAME-SKU", kind: "sale", quantity: 7 });
    await callTool(a.accessToken, "update_product", { sku: "SAME-SKU", name: "Renamed by a" });
    await callTool(a.accessToken, "update_supplier", { name: "Shared Name Supplier", leadTimeDays: 99 });

    const productB = await callTool(b.accessToken, "get_product", { sku: "SAME-SKU" });
    expect(productB.result.structuredContent).toMatchObject({ name: "Only in b", onHand: 99 });
    const supplierB = await callTool(b.accessToken, "get_supplier", { name: "Shared Name Supplier" });
    expect(supplierB.result.structuredContent.leadTimeDays).toBe(7);
  });

  it("a purchase order number in one company is invisible to the other", async () => {
    const { a, b } = await twoStockedCompanies();
    await withTenantConnection(env.HYPERDRIVE.connectionString, a.orgId, (client) =>
      createPurchaseOrder(client, a.orgId, a.userId, { supplierName: "Shared Name Supplier", lines: [{ sku: "SAME-SKU", quantity: 3 }] }),
    );
    const fromB = await callTool(b.accessToken, "get_purchase_order", { poNumber: "PO-000001" });
    expect(fromB.result.isError).toBe(true);
    expect(fromB.result.content[0].text).toContain("No purchase order PO-000001 in your company");
    expect((await callTool(b.accessToken, "list_purchase_orders")).result.structuredContent.total).toBe(0);
    expect((await callTool(b.accessToken, "suggest_reorders")).result.structuredContent.groups).toEqual([]);
  });

  it("row-level security hides the other company's rows in every inventory table and the stock view", async () => {
    const { a, b } = await twoStockedCompanies();
    for (const table of ["suppliers", "products", "stock_movements", "stock_on_hand", "purchase_orders", "purchase_order_lines"]) {
      const { rows } = await withTenantConnection(env.HYPERDRIVE.connectionString, b.orgId, (client) =>
        client.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`),
      );
      expect(rows.map((r) => r.org_id), table).not.toContain(a.orgId);
    }
  });

  it("app_user can't rewrite or delete stock history", async () => {
    const { a } = await twoStockedCompanies();
    await expect(
      withTenantConnection(env.HYPERDRIVE.connectionString, a.orgId, (client) => client.query("DELETE FROM stock_movements")),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withTenantConnection(env.HYPERDRIVE.connectionString, a.orgId, (client) => client.query("UPDATE stock_movements SET quantity = 1000")),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("company settings: each company sees and changes only its own", () => {
  it("a change in one company never shows in another", async () => {
    const alice = await createAuthorizedUser(`iso-settings-a-${crypto.randomUUID()}@karachifoods.test`);
    const bob = await createAuthorizedUser(`iso-settings-b-${crypto.randomUUID()}@lahoretraders.test`);

    const updated = await callTool(alice.accessToken, "update_company_settings", { currency: "PKR", approvalThreshold: 1234 });
    expect(updated.result.isError).toBeFalsy();

    const bobs = await callTool(bob.accessToken, "get_company_settings");
    expect(bobs.result.structuredContent).toMatchObject({ currency: "USD", approvalThreshold: 500 });
    const alices = await callTool(alice.accessToken, "get_company_settings");
    expect(alices.result.structuredContent).toMatchObject({ currency: "PKR", approvalThreshold: 1234 });
  });

  it("row-level security hides another company's settings row even from a query with no org_id filter", async () => {
    const alice = await createAuthorizedUser(`iso-rls-a-${crypto.randomUUID()}@karachifoods.test`);
    const bob = await createAuthorizedUser(`iso-rls-b-${crypto.randomUUID()}@lahoretraders.test`);
    await callTool(alice.accessToken, "update_company_settings", { currency: "EUR" });

    // As app_user (the role deployed tools use), set to Bob's company.
    const { rows } = await withTenantConnection(env.HYPERDRIVE.connectionString, bob.orgId, (client) =>
      client.query<{ org_id: string }>("SELECT org_id FROM company_settings"),
    );
    expect(rows.map((r) => r.org_id)).not.toContain(alice.orgId);
  });

  it("app_user can't write a row for another company: WITH CHECK refuses it", async () => {
    const alice = await createAuthorizedUser(`iso-check-a-${crypto.randomUUID()}@karachifoods.test`);
    const bob = await createAuthorizedUser(`iso-check-b-${crypto.randomUUID()}@lahoretraders.test`);
    await expect(
      withTenantConnection(env.HYPERDRIVE.connectionString, bob.orgId, (client) =>
        client.query("INSERT INTO company_settings (org_id, currency) VALUES ($1, 'EUR')", [alice.orgId]),
      ),
    ).rejects.toThrow(/row-level security/);
  });
});
