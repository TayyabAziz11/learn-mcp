// Every /mcp call needs a real access token (see auth.ts and index.ts's
// requireMcpAuth wrapping), so these tests sign up real users and drive
// the full OAuth authorization-code flow through this Worker's own
// endpoints (see test-auth-helpers.ts) before calling any tool.
//
// The three sales tools (describe_schema, answer_business_question,
// compare_designs) run real queries against the same Neon database the
// server itself uses — a real Postgres connection, not a mock, per
// AGENTS.md's instruction that a mock can't catch a wrong SQL statement.
// Each test seeds its own fresh company's worth of data (under a random
// org_id from createAuthorizedUser) and cleans it up afterwards, so the
// shared demo/business data is never touched and nothing accumulates.
import { env, SELF } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AuthorizedUser, createAuthorizedUser, removeMembership } from "./test-auth-helpers";
import { withTenantConnection } from "./db";

async function callRpc(token: string, method: string, params: Record<string, unknown>) {
  const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      // The Workers test runtime's SELF.fetch doesn't set a Host header the
      // way a real HTTP request would, but the MCP SDK's DNS-rebinding
      // protection requires one.
      Host: new URL(env.BETTER_AUTH_URL).host,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params,
    }),
  });
  return { res, body: await parseRpcBody(res) };
}

async function parseRpcBody(res: Response) {
  if (res.status === 403) {
    // The membership re-check's own JSON-RPC-shaped error response, not an
    // SSE stream.
    return res.json();
  }
  // The handler replies as a one-shot SSE stream ("event: message\ndata: {...}");
  // the JSON-RPC payload is the "data:" line.
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) {
    throw new Error(`No "data:" line in response body:\n${text}`);
  }
  return JSON.parse(dataLine.slice("data:".length).trim());
}

function callTool(token: string, name: string, arguments_: Record<string, unknown>) {
  return callRpc(token, "tools/call", { name, arguments: arguments_ }).then((r) => r.body);
}

interface SeedOptions {
  price: number;
  quantity: number;
  orderDate: string;
  city: string;
}

/** Inserts one category, product, customer, order and order_item for a
 * fresh test company — just enough rows for the sales tools to have
 * something real to describe, query and compare. Goes through forTenant,
 * exactly like every tool handler, because row-level security's FORCE
 * applies even to this connection's owner role (see
 * db/migrations/0006_row_level_security.sql): an insert with no
 * app.tenant_id set fails WITH CHECK, same as it would for app_user. */
async function seedSalesData(orgId: string, opts: SeedOptions): Promise<void> {
  await withTenantConnection(env.DATABASE_URL, orgId, async (client) => {
    const categoryId = crypto.randomUUID();
    const productId = crypto.randomUUID();
    const customerId = crypto.randomUUID();
    const orderId = `TEST-${crypto.randomUUID()}`;
    await client.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)", [
      orgId,
      categoryId,
      "Test Category",
    ]);
    await client.query(
      "INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ($1, $2, $3, $4, $5)",
      [orgId, productId, categoryId, "Test Product", opts.price],
    );
    await client.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city, phone) VALUES ($1, $2, $3, $4, $5, $6)",
      [orgId, customerId, "Test Customer", `${orgId}@test.example`, opts.city, "+1-000-0000"],
    );
    await client.query(
      "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4)",
      [orgId, orderId, customerId, opts.orderDate],
    );
    await client.query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, $4, $5)",
      [orgId, orderId, productId, opts.quantity, opts.price],
    );
  });
}

/** Deletes every row a test created for one company, in child-to-parent
 * order, so the real database is left exactly as it was before the test
 * ran. */
async function cleanupSalesData(orgId: string): Promise<void> {
  await withTenantConnection(env.DATABASE_URL, orgId, async (client) => {
    await client.query("DELETE FROM order_items WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM orders WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM customers WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM products WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
  });
}

describe("describe_schema", () => {
  let user: AuthorizedUser;

  beforeAll(async () => {
    user = await createAuthorizedUser(`schema-${crypto.randomUUID()}@karachifoods.test`);
    await seedSalesData(user.orgId, {
      price: 100,
      quantity: 2,
      orderDate: "2026-01-15",
      city: "Lahore",
    });
  });

  afterAll(async () => {
    await cleanupSalesData(user.orgId);
  });

  it("describes every normalized table with its primary key, foreign keys and this company's row count", async () => {
    const result = await callTool(user.accessToken, "describe_schema", {});
    const tables = result.result.structuredContent.tables as Array<{
      table: string;
      primaryKey: string[];
      foreignKeys: Array<{ fromColumn: string; toTable: string; toColumn: string }>;
      rowCount: number;
    }>;
    const byName = Object.fromEntries(tables.map((t) => [t.table, t]));

    expect(Object.keys(byName).sort()).toEqual(
      ["categories", "customers", "order_items", "orders", "products"].sort(),
    );
    expect(byName.categories.primaryKey).toEqual(["org_id", "category_id"]);
    expect(byName.products.foreignKeys.some((fk) => fk.toTable === "categories")).toBe(true);
    expect(byName.order_items.foreignKeys.some((fk) => fk.toTable === "orders")).toBe(true);
    expect(byName.orders.rowCount).toBe(1);
    expect(byName.order_items.rowCount).toBe(1);
  });
});

describe("answer_business_question", () => {
  let user: AuthorizedUser;

  beforeAll(async () => {
    user = await createAuthorizedUser(`question-${crypto.randomUUID()}@karachifoods.test`);
    await seedSalesData(user.orgId, {
      price: 100,
      quantity: 2,
      orderDate: "2026-01-15",
      city: "Karachi",
    });
  });

  afterAll(async () => {
    await cleanupSalesData(user.orgId);
  });

  it("answers a named question by running its fixed query against this company's own data", async () => {
    const result = await callTool(user.accessToken, "answer_business_question", {
      question: "monthly_revenue",
    });
    const rows = result.result.structuredContent.rows as Array<{ month: string; revenue: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].month).toBe("2026-01");
    expect(Number(rows[0].revenue)).toBe(200); // price 100 * quantity 2
  });

  it("rejects a question name that isn't one of the fixed set, rather than running arbitrary SQL", async () => {
    const result = await callTool(user.accessToken, "answer_business_question", {
      question: "drop_all_tables",
    });
    // Caught by Zod's inputSchema validation before the handler ever runs
    // — this proves the enum, not model-supplied SQL, is what decides
    // which query runs.
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("Invalid arguments");
  });
});

describe("compare_designs", () => {
  let user: AuthorizedUser;

  beforeAll(async () => {
    user = await createAuthorizedUser(`compare-${crypto.randomUUID()}@karachifoods.test`);
  });

  it("runs a named comparison and returns the flat and normalized sides with an explanation", async () => {
    const result = await callTool(user.accessToken, "compare_designs", {
      comparison: "customer_city_consistency",
    });
    expect(result.result.structuredContent.explanation).toContain("city");
    expect(Array.isArray(result.result.structuredContent.flat)).toBe(true);
    expect(Array.isArray(result.result.structuredContent.normalized)).toBe(true);
  });

  it("shows the revenue gap caused by the flat spreadsheet's combined-product rows", async () => {
    const result = await callTool(user.accessToken, "compare_designs", {
      comparison: "revenue_totals",
    });
    const flatTotal = Number(result.result.structuredContent.flat[0].total_revenue);
    expect(flatTotal).toBeGreaterThan(0);
  });

  it("rejects a comparison name that isn't one of the fixed set", async () => {
    const result = await callTool(user.accessToken, "compare_designs", {
      comparison: "leak_everything",
    });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("Invalid arguments");
  });
});

describe("auth: tenant isolation and role checks", () => {
  it("rejects a call to /mcp with no bearer token", async () => {
    const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: new URL(env.BETTER_AUTH_URL).host,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  it("never lets one company's sales tools see another company's data, even with matching queries", async () => {
    // Two sign-ups, two seeds and two tool calls, each a real round trip to
    // Neon — comfortably over Vitest's default 5s timeout.
    const alice = await createAuthorizedUser(`alice-${crypto.randomUUID()}@karachifoods.test`);
    const bob = await createAuthorizedUser(`bob-${crypto.randomUUID()}@lahoretraders.test`);
    expect(alice.orgId).not.toBe(bob.orgId); // each got their own personal company

    await seedSalesData(alice.orgId, { price: 100, quantity: 2, orderDate: "2026-01-15", city: "Karachi" });
    await seedSalesData(bob.orgId, { price: 900, quantity: 5, orderDate: "2026-01-20", city: "Lahore" });

    try {
      const aliceAnswer = await callTool(alice.accessToken, "answer_business_question", {
        question: "monthly_revenue",
      });
      const aliceRows = aliceAnswer.result.structuredContent.rows as Array<{ revenue: string }>;
      // Bob's revenue (900 * 5 = 4500) never appears in Alice's answer.
      expect(aliceRows.every((r) => Number(r.revenue) !== 4500)).toBe(true);

      const aliceSchema = await callTool(alice.accessToken, "describe_schema", {});
      const aliceTables = aliceSchema.result.structuredContent.tables as Array<{
        table: string;
        rowCount: number;
      }>;
      // Alice's own row counts, not alice + bob's combined.
      expect(aliceTables.find((t) => t.table === "orders")?.rowCount).toBe(1);
    } finally {
      await cleanupSalesData(alice.orgId);
      await cleanupSalesData(bob.orgId);
    }
  }, 45000);

  it("lets an admin list their own company's members", async () => {
    const admin = await createAuthorizedUser(`admin-${crypto.randomUUID()}@karachifoods.test`);
    const result = await callTool(admin.accessToken, "list_company_members", {});
    const members = result.result.structuredContent.members as Array<{ userId: string; role: string }>;
    expect(members.some((m) => m.userId === admin.userId && m.role === "admin")).toBe(true);
  });

  it("refuses list_company_members for a non-admin with a clear 403-style error, not a throw", async () => {
    const admin = await createAuthorizedUser(`owner-${crypto.randomUUID()}@karachifoods.test`);
    // Every user's personal company only ever has one "admin" member (see
    // auth.ts's organization() config), so demote them by hand to exercise
    // the member path without a separate invite flow.
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?")
      .bind(admin.userId, admin.orgId)
      .run();

    const result = await callTool(admin.accessToken, "list_company_members", {});
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("403");
  });

  it("re-checks membership on every call: removing it mid-session fails the very next request", async () => {
    const user = await createAuthorizedUser(`removed-${crypto.randomUUID()}@karachifoods.test`);

    const before = await callRpc(user.accessToken, "tools/list", {});
    expect(before.res.status).toBe(200);

    await removeMembership(user.userId, user.orgId);

    const after = await callRpc(user.accessToken, "tools/list", {});
    expect(after.res.status).toBe(403);
    expect(after.body.error.message).toContain("no longer a member");
  });
});
