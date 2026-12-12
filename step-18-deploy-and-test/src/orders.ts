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
  customerName: string;
  /** False when this call found an existing order for the same draftId
   * instead of inserting a new one (the idempotent-retry path above) —
   * src/index.ts uses this to emit order.created (step 15) only for a
   * genuinely new order, never for a retry that landed on one already
   * created. */
  isNew: boolean;
}

export async function createOrder(
  client: Client,
  orgId: string,
  customerId: string,
  lineItems: OrderLineItemInput[],
  // Set only by submit_draft (src/index.ts), never by the plain
  // create_order tool. Lets a retried submission land on the order it
  // already created instead of a second one — see
  // db/migrations/0012_order_draft_id.sql and this step's practice
  // question 6. Checked before any insert, inside the same transaction
  // forTenant already opened, so the check and the insert can never race
  // against a concurrent retry for this same user (one draft belongs to
  // one UserState Durable Object, which only one submit_draft call can be
  // running at a time — see src/user-state.ts).
  draftId?: string,
): Promise<CreatedOrder> {
  if (draftId) {
    const already = await client.query<{ order_id: string; order_date: string; customer_name: string }>(
      `SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer_name
       FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       WHERE o.org_id = $1 AND o.draft_id = $2`,
      [orgId, draftId],
    );
    if (already.rowCount && already.rowCount > 0) {
      const row = already.rows[0];
      const totals = await client.query<{ total: string }>(
        "SELECT COALESCE(SUM(quantity * unit_price), 0) AS total FROM order_items WHERE org_id = $1 AND order_id = $2",
        [orgId, row.order_id],
      );
      return {
        orderId: row.order_id,
        orderDate: row.order_date,
        total: Number(totals.rows[0]?.total ?? 0).toFixed(2),
        customerName: row.customer_name,
        isNew: false,
      };
    }
  }

  const customer = await client.query<{ customer_id: string; name: string }>(
    "SELECT customer_id, name FROM customers WHERE org_id = $1 AND customer_id = $2",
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
    "INSERT INTO orders (org_id, order_id, customer_id, order_date, draft_id) VALUES ($1, $2, $3, CURRENT_DATE, $4)",
    [orgId, orderId, customerId, draftId ?? null],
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
    customerName: customer.rows[0].name,
    isNew: true,
  };
}
