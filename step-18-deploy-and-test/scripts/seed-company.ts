// Copies the 'demo' company's categories/products/customers/orders/
// order_items into a real company (org_id), so a signed-in account sees
// sample data instead of an empty database. Run once per company, after
// that company exists (i.e. after someone has signed in at least once on
// the deployed or local step-16 server, which creates their organization
// row in D1 via Better Auth's organization plugin).
//
// Usage:
//   npx tsx --env-file=.dev.vars scripts/seed-company.ts <orgId>
//
// Find your own orgId by querying the staging auth database, e.g.:
//   npx cf d1 query 6427bdae-a7c3-43e3-9243-17c07d8eeea1 \
//     --sql "select id, name from organization"
import { Client } from "pg";

async function main() {
  const orgId = process.argv[2];
  if (!orgId) {
    throw new Error("Usage: seed-company.ts <orgId>");
  }
  if (orgId === "demo") {
    throw new Error("orgId must not be 'demo' — that's the source company, not a target.");
  }

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  client.on("error", (err) => console.error("Postgres client error:", err));
  await client.connect();

  try {
    await client.query("BEGIN");

    const existing = await client.query("SELECT 1 FROM categories WHERE org_id = $1 LIMIT 1", [
      orgId,
    ]);
    if ((existing.rowCount ?? 0) > 0) {
      throw new Error(`Company ${orgId} already has data — not overwriting it.`);
    }

    // Row ids (category_id, product_id, customer_id) are reused as-is
    // across the copy: the primary key is (org_id, id), so the same id
    // under a different org_id is still a distinct, valid row, and
    // reusing it keeps "this company's Widget A" traceable back to the
    // demo catalog it came from.
    await client.query(
      "INSERT INTO categories (org_id, category_id, name) SELECT $1, category_id, name FROM categories WHERE org_id = 'demo'",
      [orgId],
    );
    // description comes along; description_embedding does not — each
    // company's own row gets its own embedding from `npm run embed`,
    // never a copy of another company's (or the demo catalog's) vector.
    await client.query(
      "INSERT INTO products (org_id, product_id, category_id, name, price, description) SELECT $1, product_id, category_id, name, price, description FROM products WHERE org_id = 'demo'",
      [orgId],
    );
    await client.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city, phone) SELECT $1, customer_id, name, email, city, phone FROM customers WHERE org_id = 'demo'",
      [orgId],
    );
    await client.query(
      "INSERT INTO orders (org_id, order_id, customer_id, order_date) SELECT $1, order_id, customer_id, order_date FROM orders WHERE org_id = 'demo'",
      [orgId],
    );
    await client.query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = 'demo'",
      [orgId],
    );

    await client.query("COMMIT");
    console.log(`Seeded company ${orgId} from the 'demo' company.`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
