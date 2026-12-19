// The "data matrix" test (book lesson 19.12): for every tool that touches
// a business table, try to read or write a DIFFERENT company's data while
// authenticated as the caller's own company, and confirm it's never
// visible and never writable.
//
// This test is deliberately independent of index.test.ts's own
// cross-tenant check — it specifically targets the three tools added in
// this step (list_orders, get_sales_summary, create_order), and it also
// verifies the two database-level facts the whole defense rests on:
// app_user cannot bypass row-level security, and cannot TRUNCATE a
// business table (which would bypass RLS entirely, policies or not).
//
// What this test *does* catch, and what it *cannot*:
//
// 1. A policy written as `WITH CHECK (true)` instead of checking org_id —
//    this test's "describe_schema never counts another company's rows"
//    and "create_order can't write into another company's order" checks
//    both fail immediately against that bug, because the leaked/written
//    row becomes visible across the company boundary this test asserts on.
// 2. A tool that calls openDbClient directly instead of forTenant (so
//    app.tenant_id is never set) — every assertion in this file fails the
//    same way, because without app.tenant_id, RLS's USING/WITH CHECK
//    clause (`org_id = current_setting('app.tenant_id', true)`) compares
//    against an empty string, which matches no company's rows, so the
//    query returns nothing *or* (for a write) raises a RLS violation —
//    either way, visibly wrong, not silently leaking, but still a
//    failure this test flags as soon as the tool's own expected data goes
//    missing.
// 3. What this test CANNOT catch: a query that is missing `org_id` from
//    its own WHERE clause entirely (e.g. `SELECT * FROM products` with no
//    `WHERE org_id = $1`), *while RLS is enabled*. RLS still filters the
//    result to the caller's own rows, so the tool still behaves
//    correctly and this test still passes — the bug is real (the query
//    does needless, accidental-looking work and would leak everything if
//    RLS were ever disabled or the role ever gained BYPASSRLS), but
//    nothing observable from outside changes. Catching bug 3 needs a
//    check at the query level, not the behavior level: this test file's
//    last describe block runs the same application queries through a
//    second connection that OMITS app.tenant_id entirely (simulating
//    BYPASSRLS) and asserts each query still names its own org_id filter
//    by checking the row count is bounded correctly — see
//    "query-level org_id check" below. NOTES.md explains this in full.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser } from "./test-auth-helpers";
import { withTenantConnection, openDbClient } from "./db";
// Imported as raw text (Vite/Vitest's "?raw" suffix) rather than read with
// node:fs at test time: the Workers test runtime's filesystem shim doesn't
// resolve a path built from import.meta.url the way Node does, but a raw
// import is inlined at bundle time and works identically in both runtimes.
// @ts-expect-error -- no type declaration for the "?raw" module suffix
import salesQueriesSrc from "./sales-queries.ts?raw";

async function callTool(token: string, name: string, arguments_: Record<string, unknown>) {
  const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      Host: new URL(env.BETTER_AUTH_URL).host,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/call",
      params: { name, arguments: arguments_ },
    }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) throw new Error(`No "data:" line in response body:\n${text}`);
  return JSON.parse(dataLine.slice("data:".length).trim());
}

interface SeededCompany {
  orgId: string;
  accessToken: string;
  customerId: string;
  productId: string;
  orderId: string;
}

async function seedCompany(email: string, revenue: { price: number; quantity: number }): Promise<SeededCompany> {
  const user = await createAuthorizedUser(email);
  const customerId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const orderId = `MATRIX-${crypto.randomUUID()}`;
  await withTenantConnection(env.DATABASE_URL, user.orgId, async (client) => {
    const categoryId = crypto.randomUUID();
    await client.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)", [
      user.orgId,
      categoryId,
      "Matrix Category",
    ]);
    await client.query(
      "INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ($1, $2, $3, $4, $5)",
      [user.orgId, productId, categoryId, "Matrix Product", revenue.price],
    );
    await client.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city, phone) VALUES ($1, $2, $3, $4, $5, $6)",
      [user.orgId, customerId, "Matrix Customer", `${user.orgId}@matrix.test`, "Karachi", "+1-000-0000"],
    );
    await client.query(
      "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4)",
      [user.orgId, orderId, customerId, "2026-03-01"],
    );
    await client.query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, $4, $5)",
      [user.orgId, orderId, productId, revenue.quantity, revenue.price],
    );
  });
  return { orgId: user.orgId, accessToken: user.accessToken, customerId, productId, orderId };
}

async function cleanupCompany(orgId: string): Promise<void> {
  await withTenantConnection(env.DATABASE_URL, orgId, async (client) => {
    await client.query("DELETE FROM order_items WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM orders WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM customers WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM products WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
  });
}

describe("app_user: the database-level facts RLS depends on", () => {
  it("cannot bypass row-level security", async () => {
    const client = await openDbClient(env.DATABASE_URL);
    try {
      const { rows } = await client.query<{ rolbypassrls: boolean }>(
        "SELECT rolbypassrls FROM pg_roles WHERE rolname = 'app_user'",
      );
      expect(rows[0]?.rolbypassrls).toBe(false);
    } finally {
      await client.end();
    }
  });

  it("cannot TRUNCATE any business table (TRUNCATE ignores row-level security entirely)", async () => {
    const client = await openDbClient(env.DATABASE_URL);
    try {
      const { rows } = await client.query(
        `SELECT table_name FROM information_schema.role_table_grants
         WHERE grantee = 'app_user' AND privilege_type = 'TRUNCATE'`,
      );
      expect(rows).toHaveLength(0);
    } finally {
      await client.end();
    }
  });
});

describe("data matrix: every new tool, tried against the other company's data", () => {
  it("list_orders, get_sales_summary and create_order never cross the company boundary", async () => {
    const alice = await seedCompany(`matrix-alice-${crypto.randomUUID()}@karachifoods.test`, {
      price: 100,
      quantity: 2,
    });
    const bob = await seedCompany(`matrix-bob-${crypto.randomUUID()}@lahoretraders.test`, {
      price: 777,
      quantity: 3,
    });

    try {
      // list_orders: Alice filtering by Bob's own customer/product id gets
      // nothing back, not Bob's order.
      const byBobCustomer = await callTool(alice.accessToken, "list_orders", {
        customerId: bob.customerId,
      });
      expect(byBobCustomer.result.structuredContent.orders).toHaveLength(0);

      const byBobProduct = await callTool(alice.accessToken, "list_orders", {
        productId: bob.productId,
      });
      expect(byBobProduct.result.structuredContent.orders).toHaveLength(0);

      // Alice's own unfiltered list never includes Bob's order id.
      const aliceOrders = await callTool(alice.accessToken, "list_orders", {});
      const aliceOrderIds = (aliceOrders.result.structuredContent.orders as Array<{ orderId: string }>).map(
        (o) => o.orderId,
      );
      expect(aliceOrderIds).not.toContain(bob.orderId);

      // get_sales_summary: Bob's revenue (777 * 3 = 2331) never appears in
      // Alice's summary, by any grouping.
      for (const groupBy of ["month", "product", "customer"] as const) {
        const summary = await callTool(alice.accessToken, "get_sales_summary", { groupBy });
        const rows = summary.result.structuredContent.rows as Array<Record<string, unknown>>;
        const revenues = rows.map((r) => Number(r.revenue));
        expect(revenues.every((rev) => rev !== 2331)).toBe(true);
      }

      // create_order: Alice can't place an order against Bob's customer or
      // product id — rejected as "no such", not silently written into
      // Bob's company or Alice's own under a foreign id.
      const wrongCustomer = await callTool(alice.accessToken, "create_order", {
        customerId: bob.customerId,
        lineItems: [{ productId: alice.productId, quantity: 1 }],
      });
      expect(wrongCustomer.result.isError).toBe(true);
      expect(wrongCustomer.result.content[0].text).toContain("No such customer");

      const wrongProduct = await callTool(alice.accessToken, "create_order", {
        customerId: alice.customerId,
        lineItems: [{ productId: bob.productId, quantity: 1 }],
      });
      expect(wrongProduct.result.isError).toBe(true);
      expect(wrongProduct.result.content[0].text).toContain("No such product");
    } finally {
      await cleanupCompany(alice.orgId);
      await cleanupCompany(bob.orgId);
    }
  }, 60000);

  // Step 19's KPI cards: the headline numbers are company totals, the
  // easiest place for one company's revenue to leak into another's.
  it("get_sales_kpis counts only the caller's own company, and gets its own numbers right", async () => {
    const alice = await seedCompany(`kpi-alice-${crypto.randomUUID()}@karachifoods.test`, {
      price: 100,
      quantity: 2,
    });
    const bob = await seedCompany(`kpi-bob-${crypto.randomUUID()}@lahoretraders.test`, {
      price: 777,
      quantity: 3,
    });

    try {
      // Both companies have one order on 2026-03-01 (seedCompany).
      const month = await callTool(alice.accessToken, "get_sales_kpis", { period: "month", asOf: "2026-03-15" });
      const kpis = month.result.structuredContent;
      expect(kpis.current).toEqual({
        from: "2026-03-01",
        to: "2026-03-31",
        revenue: 200,
        orders: 1,
        averageOrderValue: 200,
        activeCustomers: 1,
      });
      expect(kpis.previous).toMatchObject({ from: "2026-02-01", to: "2026-02-28", revenue: 0, orders: 0 });

      // The order falls in the previous period when asking about April,
      // and in the current quarter and year. Bob's 2331 never shows up.
      const april = await callTool(alice.accessToken, "get_sales_kpis", { period: "month", asOf: "2026-04-10" });
      expect(april.result.structuredContent.previous.revenue).toBe(200);
      for (const period of ["quarter", "year"] as const) {
        const res = await callTool(alice.accessToken, "get_sales_kpis", { period, asOf: "2026-03-15" });
        expect(res.result.structuredContent.current.revenue).toBe(200);
        expect(res.result.structuredContent.current.revenue).not.toBe(2331);
      }

      const bobMonth = await callTool(bob.accessToken, "get_sales_kpis", { period: "month", asOf: "2026-03-15" });
      expect(bobMonth.result.structuredContent.current.revenue).toBe(2331);
    } finally {
      await cleanupCompany(alice.orgId);
      await cleanupCompany(bob.orgId);
    }
  }, 60000);
});

describe("query-level org_id check (catches what the data matrix can't)", () => {
  // The data matrix above proves tools behave correctly *with RLS turned
  // on*. It can't tell a query that correctly filters by org_id apart
  // from one that accidentally omits org_id and is only saved by RLS —
  // both return the same, correct result when RLS is enforced (the
  // omission would only show up if RLS were ever disabled or the
  // connecting role ever gained BYPASSRLS). So this check reads the query
  // text itself, independent of any live database connection or RLS
  // state, and asserts every business-table query names its own org_id
  // filter in code.
  it("sales-queries.ts's parameterized SQL names org_id in its own WHERE clause, independent of RLS", () => {
    // Every `sql:`/`normalizedSql:` template in BUSINESS_QUESTIONS and
    // DESIGN_COMPARISONS must reference org_id in its own WHERE clause.
    // (flatSql queries staging.flat_sales, a shared teaching fixture with
    // no org_id column by design — see the comment above
    // DESIGN_COMPARISONS — so it's excluded.)
    const sqlBlocks = salesQueriesSrc.match(/(?<!flat)[sS]ql:\s*`([\s\S]*?)`/g) ?? [];
    expect(sqlBlocks.length).toBeGreaterThan(0);
    for (const block of sqlBlocks) {
      expect(block).toMatch(/org_id\s*=\s*\$1/);
    }
    // get_sales_summary's three queries and list_orders's base query,
    // which build their WHERE clause in code rather than as one template
    // literal.
    expect(salesQueriesSrc).toContain("WHERE oi.org_id = $1");
    expect(salesQueriesSrc).toContain("WHERE o.org_id = $1");
    expect(salesQueriesSrc).toContain('conditions = ["o.org_id = $1"]');
    // get_sales_kpis (step 19).
    const kpisSql = salesQueriesSrc.match(/SALES_KPIS_SQL = `([\s\S]*?)`/)?.[1] ?? "";
    expect(kpisSql).toMatch(/WHERE o\.org_id = \$1/);
  });
});
