// create_order's validation and insert logic. Runs inside forTenant's
// transaction (see db.ts), so every statement here already has
// app.tenant_id set and is still subject to row-level security — this
// code adds its own org_id checks too, so a caller gets one clear
// business error ("no such customer") instead of a generic RLS-filtered
// empty result it can't act on. Keeping both is defense in depth, not
// redundancy: RLS is the backstop if this validation is ever skipped or
// buggy, not the primary error path a user should see.
import type { Client } from "pg";

export class OrderValidationError extends Error {}

export interface OrderLineItemInput {
  productId: string;
  quantity: number;
}

export interface CreatedOrder {
  orderId: string;
  orderDate: string;
  total: string;
}

export async function createOrder(
  client: Client,
  orgId: string,
  customerId: string,
  lineItems: OrderLineItemInput[],
): Promise<CreatedOrder> {
  const customer = await client.query<{ customer_id: string }>(
    "SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = $2",
    [orgId, customerId],
  );
  if (customer.rowCount === 0) {
    // Same message regardless of whether the id belongs to another
    // company (filtered out by RLS) or doesn't exist at all — a caller
    // must not be able to tell those two cases apart (lesson 19.10).
    throw new OrderValidationError(`No such customer: ${customerId}`);
  }

  // One round trip for every product's current price, instead of one
  // query per line item.
  const productIds = [...new Set(lineItems.map((l) => l.productId))];
  const products = await client.query<{ product_id: string; price: string }>(
    "SELECT product_id, price FROM products WHERE org_id = $1 AND product_id = ANY($2)",
    [orgId, productIds],
  );
  const priceByProduct = new Map(products.rows.map((p) => [p.product_id, p.price]));
  for (const productId of productIds) {
    if (!priceByProduct.has(productId)) {
      throw new OrderValidationError(`No such product: ${productId}`);
    }
  }

  const orderId = crypto.randomUUID();
  await client.query(
    "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, CURRENT_DATE)",
    [orgId, orderId, customerId],
  );

  let total = 0;
  let lineNo = 1;
  for (const item of lineItems) {
    // unit_price is copied from the catalog NOW, never looked up again
    // later — see the comment on order_items in
    // db/migrations/0004_3nf_extract_customers_orders.sql.
    const unitPrice = priceByProduct.get(item.productId) as string;
    await client.query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6)",
      [orgId, orderId, lineNo, item.productId, item.quantity, unitPrice],
    );
    total += item.quantity * Number(unitPrice);
    lineNo += 1;
  }

  const inserted = await client.query<{ order_date: string }>(
    "SELECT to_char(order_date, 'YYYY-MM-DD') AS order_date FROM orders WHERE org_id = $1 AND order_id = $2",
    [orgId, orderId],
  );
  return {
    orderId,
    orderDate: inserted.rows[0]?.order_date ?? "",
    total: total.toFixed(2),
  };
}
