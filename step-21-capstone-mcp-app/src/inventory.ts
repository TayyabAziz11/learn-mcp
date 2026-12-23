// The data layer for products, suppliers and stock: plain functions that take
// a client already scoped to one company by forTenant (src/tenant-router.ts)
// and return typed rows. No MCP and no tenancy decisions here. Every query
// still names org_id itself, so it stays right even if row-level security
// were ever switched off (lesson 19.10); RLS is the second wall.
import type { Client } from "pg";

/** A recoverable problem with the caller's request (unknown SKU, stock
 * would go below zero...). Tools turn it into an isError result whose text
 * says what to do next; anything else is a real fault. */
export class InventoryError extends Error {}

export type StockStatus = "ok" | "low" | "out";

export interface StockRow {
  sku: string;
  name: string;
  unit: string;
  onHand: number;
  reorderPoint: number;
  reorderQuantity: number;
  unitCost: number;
  supplierName: string | null;
  status: StockStatus;
}

export type StockFilter = "all" | "low" | "out";

interface StockDbRow {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  reorder_quantity: number;
  unit_cost: string;
  supplier_name: string | null;
}

function statusOf(onHand: number, reorderPoint: number): StockStatus {
  if (onHand <= 0) return "out";
  return onHand <= reorderPoint ? "low" : "ok";
}

function toStockRow(r: StockDbRow): StockRow {
  return {
    sku: r.sku,
    name: r.name,
    unit: r.unit,
    onHand: r.on_hand,
    reorderPoint: r.reorder_point,
    reorderQuantity: r.reorder_quantity,
    unitCost: Number(r.unit_cost),
    supplierName: r.supplier_name,
    status: statusOf(r.on_hand, r.reorder_point),
  };
}

const STOCK_SELECT = `
  SELECT p.sku, p.name, p.unit, s.on_hand, p.reorder_point, p.reorder_quantity, p.unit_cost,
         sup.name AS supplier_name
  FROM products p
  JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
  LEFT JOIN suppliers sup ON sup.org_id = p.org_id AND sup.supplier_id = p.preferred_supplier_id`;

/** Active products with their stock, filtered and searched, paginated. */
export async function listStock(
  client: Client,
  orgId: string,
  opts: { filter: StockFilter; search?: string; limit: number; offset: number },
): Promise<{ rows: StockRow[]; total: number }> {
  const conditions = ["p.org_id = $1", "p.active"];
  const params: unknown[] = [orgId];
  if (opts.filter === "low") conditions.push("s.on_hand <= p.reorder_point");
  if (opts.filter === "out") conditions.push("s.on_hand <= 0");
  if (opts.search) {
    params.push(`%${opts.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    conditions.push(`(p.name ILIKE $${params.length} OR p.sku ILIKE $${params.length})`);
  }
  const where = conditions.join(" AND ");
  const { rows: countRows } = await client.query<{ n: number }>(
    `SELECT COUNT(*)::INTEGER AS n FROM products p JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id WHERE ${where}`,
    params,
  );
  params.push(opts.limit, opts.offset);
  const { rows } = await client.query<StockDbRow>(
    `${STOCK_SELECT} WHERE ${where}
     ORDER BY (s.on_hand <= 0) DESC, (s.on_hand <= p.reorder_point) DESC, p.name
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return { rows: rows.map(toStockRow), total: countRows[0]?.n ?? 0 };
}

export interface ProductDetail extends StockRow {
  active: boolean;
  recentMovements: MovementRow[];
}

export async function getProduct(client: Client, orgId: string, sku: string): Promise<ProductDetail> {
  const { rows } = await client.query<StockDbRow & { active: boolean }>(
    `${STOCK_SELECT.replace("SELECT p.sku,", "SELECT p.active, p.sku,")} WHERE p.org_id = $1 AND lower(p.sku) = lower($2)`,
    [orgId, sku],
  );
  const row = rows[0];
  if (!row) throw new InventoryError(`No product with SKU "${sku}" in your company. Use show_stock to search by name.`);
  const recentMovements = (await listMovements(client, orgId, { sku, limit: 10, offset: 0 })).rows;
  return { ...toStockRow(row), active: row.active, recentMovements };
}

/** Looks up a product by SKU (case-insensitive), or explains how to find it. */
async function productIdForSku(client: Client, orgId: string, sku: string, opts: { lock?: boolean } = {}): Promise<string> {
  const { rows } = await client.query<{ product_id: string }>(
    `SELECT product_id FROM products WHERE org_id = $1 AND lower(sku) = lower($2)${opts.lock ? " FOR UPDATE" : ""}`,
    [orgId, sku],
  );
  if (!rows[0]) throw new InventoryError(`No product with SKU "${sku}" in your company. Use show_stock to search by name.`);
  return rows[0].product_id;
}

async function supplierIdForName(client: Client, orgId: string, name: string): Promise<string> {
  const { rows } = await client.query<{ supplier_id: string }>(
    "SELECT supplier_id FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)",
    [orgId, name],
  );
  if (!rows[0]) throw new InventoryError(`No supplier named "${name}" in your company. Use list_suppliers to see their names.`);
  return rows[0].supplier_id;
}

export interface MovementRow {
  sku: string;
  productName: string;
  quantity: number;
  kind: MovementKind;
  reference: string | null;
  note: string | null;
  createdAt: string;
}

export type MovementKind = "receipt" | "sale" | "adjustment" | "count";

export async function listMovements(
  client: Client,
  orgId: string,
  opts: { sku?: string; kind?: MovementKind; limit: number; offset: number },
): Promise<{ rows: MovementRow[]; total: number }> {
  const conditions = ["m.org_id = $1"];
  const params: unknown[] = [orgId];
  if (opts.sku) {
    params.push(opts.sku);
    conditions.push(`lower(p.sku) = lower($${params.length})`);
  }
  if (opts.kind) {
    params.push(opts.kind);
    conditions.push(`m.kind = $${params.length}`);
  }
  const where = conditions.join(" AND ");
  const from = "FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id";
  const { rows: countRows } = await client.query<{ n: number }>(`SELECT COUNT(*)::INTEGER AS n ${from} WHERE ${where}`, params);
  params.push(opts.limit, opts.offset);
  const { rows } = await client.query<{
    sku: string;
    name: string;
    quantity: number;
    kind: MovementKind;
    reference: string | null;
    note: string | null;
    created_at: Date;
  }>(
    `SELECT p.sku, p.name, m.quantity, m.kind, m.reference, m.note, m.created_at ${from}
     WHERE ${where} ORDER BY m.created_at DESC, m.movement_id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return {
    rows: rows.map((r) => ({
      sku: r.sku,
      productName: r.name,
      quantity: r.quantity,
      kind: r.kind,
      reference: r.reference,
      note: r.note,
      createdAt: r.created_at.toISOString(),
    })),
    total: countRows[0]?.n ?? 0,
  };
}

export interface RecordedMovement {
  sku: string;
  kind: MovementKind;
  /** The signed change this movement made. */
  change: number;
  onHandBefore: number;
  onHandAfter: number;
  /** False when the idempotency key was already used: nothing new was recorded. */
  isNew: boolean;
}

/**
 * Records one stock movement. `quantity` is what the person says: units
 * received, units sold, the signed size of an adjustment, or the number
 * counted on the shelf for a count.
 *
 * The product row is locked (FOR UPDATE) for the rest of the transaction,
 * so two clerks recording the same product at the same moment take turns:
 * the second reads the stock after the first's movement, and the count
 * stays right. Stock may never go below zero.
 */
export async function recordMovement(
  client: Client,
  orgId: string,
  userId: string,
  input: { sku: string; kind: MovementKind; quantity: number; reference?: string; note?: string; idempotencyKey: string },
): Promise<RecordedMovement> {
  const productId = await productIdForSku(client, orgId, input.sku, { lock: true });

  // A retry of a call that already went through: report it, record nothing.
  const { rows: existing } = await client.query<{ quantity: number; kind: MovementKind; product_id: string }>(
    "SELECT quantity, kind, product_id FROM stock_movements WHERE org_id = $1 AND idempotency_key = $2",
    [orgId, input.idempotencyKey],
  );
  const onHand = await onHandOf(client, orgId, productId);
  if (existing[0]) {
    if (existing[0].product_id !== productId || existing[0].kind !== input.kind) {
      throw new InventoryError("This idempotency key was already used for a different movement. Use a new key for a new movement.");
    }
    return { sku: input.sku, kind: input.kind, change: existing[0].quantity, onHandBefore: onHand - existing[0].quantity, onHandAfter: onHand, isNew: false };
  }

  let change: number;
  switch (input.kind) {
    case "receipt":
      if (input.quantity <= 0) throw new InventoryError("A receipt adds stock: give the number of units received, above zero.");
      change = input.quantity;
      break;
    case "sale":
      if (input.quantity <= 0) throw new InventoryError("A sale takes stock away: give the number of units sold, above zero.");
      change = -input.quantity;
      break;
    case "adjustment":
      if (input.quantity === 0) throw new InventoryError("An adjustment of zero changes nothing. Give a positive or negative number.");
      change = input.quantity;
      break;
    case "count":
      if (input.quantity < 0) throw new InventoryError("A count is the number of units on the shelf, zero or more.");
      change = input.quantity - onHand;
      if (change === 0) {
        return { sku: input.sku, kind: "count", change: 0, onHandBefore: onHand, onHandAfter: onHand, isNew: false };
      }
      break;
  }
  if (onHand + change < 0) {
    throw new InventoryError(
      `That would take ${input.sku} below zero: ${onHand} on hand, change ${change}. Check the number, or record a count of what is really on the shelf.`,
    );
  }
  await client.query(
    `INSERT INTO stock_movements (org_id, product_id, quantity, kind, reference, note, created_by, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [orgId, productId, change, input.kind, input.reference ?? null, input.note ?? null, userId, input.idempotencyKey],
  );
  return { sku: input.sku, kind: input.kind, change, onHandBefore: onHand, onHandAfter: onHand + change, isNew: true };
}

async function onHandOf(client: Client, orgId: string, productId: string): Promise<number> {
  const { rows } = await client.query<{ on_hand: number }>(
    "SELECT on_hand FROM stock_on_hand WHERE org_id = $1 AND product_id = $2",
    [orgId, productId],
  );
  return rows[0]?.on_hand ?? 0;
}

export interface ProductInput {
  sku: string;
  name: string;
  unit?: string;
  unitCost: number;
  reorderPoint?: number;
  reorderQuantity?: number;
  supplierName?: string;
}

export async function addProduct(client: Client, orgId: string, input: ProductInput): Promise<StockRow> {
  const supplierId = input.supplierName ? await supplierIdForName(client, orgId, input.supplierName) : null;
  try {
    await client.query("SAVEPOINT add_product");
    await client.query(
      `INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_quantity, preferred_supplier_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [orgId, input.sku, input.name, input.unit ?? "each", input.unitCost, input.reorderPoint ?? 0, input.reorderQuantity ?? 1, supplierId],
    );
    await client.query("RELEASE SAVEPOINT add_product");
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT add_product");
    if ((err as { code?: string }).code === "23505") {
      throw new InventoryError(`Your company already has a product with SKU "${input.sku}". Use update_product to change it.`);
    }
    throw err;
  }
  return (await getProduct(client, orgId, input.sku)) as StockRow;
}

export async function updateProduct(
  client: Client,
  orgId: string,
  sku: string,
  patch: Partial<Omit<ProductInput, "sku">> & { active?: boolean },
): Promise<ProductDetail> {
  const productId = await productIdForSku(client, orgId, sku, { lock: true });
  const supplierId = patch.supplierName ? await supplierIdForName(client, orgId, patch.supplierName) : undefined;
  const sets: string[] = [];
  const params: unknown[] = [orgId, productId];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (patch.name !== undefined) set("name", patch.name);
  if (patch.unit !== undefined) set("unit", patch.unit);
  if (patch.unitCost !== undefined) set("unit_cost", patch.unitCost);
  if (patch.reorderPoint !== undefined) set("reorder_point", patch.reorderPoint);
  if (patch.reorderQuantity !== undefined) set("reorder_quantity", patch.reorderQuantity);
  if (supplierId !== undefined) set("preferred_supplier_id", supplierId);
  if (patch.active !== undefined) set("active", patch.active);
  if (sets.length > 0) {
    await client.query(`UPDATE products SET ${sets.join(", ")} WHERE org_id = $1 AND product_id = $2`, params);
  }
  return getProduct(client, orgId, sku);
}

export interface SupplierRow {
  name: string;
  email: string | null;
  phone: string | null;
  leadTimeDays: number;
  paymentTerms: string | null;
  notes: string | null;
  productCount: number;
  openOrders: number;
}

const SUPPLIER_SELECT = `
  SELECT s.name, s.email, s.phone, s.lead_time_days, s.payment_terms, s.notes,
         (SELECT COUNT(*)::INTEGER FROM products p WHERE p.org_id = s.org_id AND p.preferred_supplier_id = s.supplier_id AND p.active) AS product_count,
         (SELECT COUNT(*)::INTEGER FROM purchase_orders o WHERE o.org_id = s.org_id AND o.supplier_id = s.supplier_id
            AND o.status IN ('pending_approval', 'approved', 'sent')) AS open_orders
  FROM suppliers s`;

interface SupplierDbRow {
  name: string;
  email: string | null;
  phone: string | null;
  lead_time_days: number;
  payment_terms: string | null;
  notes: string | null;
  product_count: number;
  open_orders: number;
}

function toSupplierRow(r: SupplierDbRow): SupplierRow {
  return {
    name: r.name,
    email: r.email,
    phone: r.phone,
    leadTimeDays: r.lead_time_days,
    paymentTerms: r.payment_terms,
    notes: r.notes,
    productCount: r.product_count,
    openOrders: r.open_orders,
  };
}

export async function listSuppliers(client: Client, orgId: string): Promise<SupplierRow[]> {
  const { rows } = await client.query<SupplierDbRow>(`${SUPPLIER_SELECT} WHERE s.org_id = $1 ORDER BY s.name LIMIT 200`, [orgId]);
  return rows.map(toSupplierRow);
}

export async function getSupplier(client: Client, orgId: string, name: string): Promise<SupplierRow> {
  const { rows } = await client.query<SupplierDbRow>(`${SUPPLIER_SELECT} WHERE s.org_id = $1 AND lower(s.name) = lower($2)`, [orgId, name]);
  if (!rows[0]) throw new InventoryError(`No supplier named "${name}" in your company. Use list_suppliers to see their names.`);
  return toSupplierRow(rows[0]);
}

export interface SupplierInput {
  name: string;
  email?: string;
  phone?: string;
  leadTimeDays?: number;
  paymentTerms?: string;
  notes?: string;
}

export async function addSupplier(client: Client, orgId: string, input: SupplierInput): Promise<SupplierRow> {
  try {
    await client.query("SAVEPOINT add_supplier");
    await client.query(
      `INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [orgId, input.name, input.email ?? null, input.phone ?? null, input.leadTimeDays ?? 7, input.paymentTerms ?? null, input.notes ?? null],
    );
    await client.query("RELEASE SAVEPOINT add_supplier");
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT add_supplier");
    if ((err as { code?: string }).code === "23505") {
      throw new InventoryError(`Your company already has a supplier named "${input.name}". Use update_supplier to change it.`);
    }
    throw err;
  }
  return getSupplier(client, orgId, input.name);
}

export async function updateSupplier(
  client: Client,
  orgId: string,
  name: string,
  patch: Partial<Omit<SupplierInput, "name">> & { newName?: string },
): Promise<SupplierRow> {
  const supplierId = await supplierIdForName(client, orgId, name);
  const sets: string[] = [];
  const params: unknown[] = [orgId, supplierId];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (patch.newName !== undefined) set("name", patch.newName);
  if (patch.email !== undefined) set("email", patch.email);
  if (patch.phone !== undefined) set("phone", patch.phone);
  if (patch.leadTimeDays !== undefined) set("lead_time_days", patch.leadTimeDays);
  if (patch.paymentTerms !== undefined) set("payment_terms", patch.paymentTerms);
  if (patch.notes !== undefined) set("notes", patch.notes);
  if (sets.length > 0) {
    try {
      await client.query("SAVEPOINT update_supplier");
      await client.query(`UPDATE suppliers SET ${sets.join(", ")} WHERE org_id = $1 AND supplier_id = $2`, params);
      await client.query("RELEASE SAVEPOINT update_supplier");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT update_supplier");
      if ((err as { code?: string }).code === "23505") {
        throw new InventoryError(`Your company already has a supplier named "${patch.newName}".`);
      }
      throw err;
    }
  }
  return getSupplier(client, orgId, patch.newName ?? name);
}

export interface ReorderSuggestion {
  supplierName: string | null;
  lines: Array<{ sku: string; name: string; onHand: number; reorderPoint: number; suggestedQuantity: number; unitCost: number }>;
  total: number;
}

/** Active products at or below their reorder point, grouped by preferred
 * supplier. The suggested quantity is the product's reorder quantity, less
 * anything already on an open order, so an order already on its way isn't
 * ordered twice. */
export async function suggestReorders(client: Client, orgId: string): Promise<ReorderSuggestion[]> {
  const { rows } = await client.query<{
    supplier_name: string | null;
    sku: string;
    name: string;
    on_hand: number;
    reorder_point: number;
    reorder_quantity: number;
    on_order: number;
    unit_cost: string;
  }>(
    `SELECT sup.name AS supplier_name, p.sku, p.name, s.on_hand, p.reorder_point, p.reorder_quantity, p.unit_cost,
            COALESCE((SELECT SUM(l.quantity) FROM purchase_order_lines l
                        JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
                       WHERE l.org_id = p.org_id AND l.product_id = p.product_id
                         AND o.status IN ('pending_approval', 'approved', 'sent')), 0)::INTEGER AS on_order
     FROM products p
     JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
     LEFT JOIN suppliers sup ON sup.org_id = p.org_id AND sup.supplier_id = p.preferred_supplier_id
     WHERE p.org_id = $1 AND p.active AND s.on_hand <= p.reorder_point
     ORDER BY sup.name NULLS LAST, p.name
     LIMIT 200`,
    [orgId],
  );
  const groups = new Map<string | null, ReorderSuggestion>();
  for (const r of rows) {
    const suggestedQuantity = Math.max(0, r.reorder_quantity - r.on_order);
    if (suggestedQuantity === 0) continue;
    const group = groups.get(r.supplier_name) ?? { supplierName: r.supplier_name, lines: [], total: 0 };
    const unitCost = Number(r.unit_cost);
    group.lines.push({ sku: r.sku, name: r.name, onHand: r.on_hand, reorderPoint: r.reorder_point, suggestedQuantity, unitCost });
    group.total = Math.round((group.total + suggestedQuantity * unitCost) * 100) / 100;
    groups.set(r.supplier_name, group);
  }
  return [...groups.values()];
}

export interface InventoryKpis {
  stockValue: number;
  activeProducts: number;
  lowStock: number;
  outOfStock: number;
  openOrders: { pendingApproval: number; approved: number; sent: number };
  openOrderValue: number;
  /** Average days from sent to received, over orders received in the last 90 days; null if none. */
  averageDeliveryDays: number | null;
}

export async function getInventoryKpis(client: Client, orgId: string): Promise<InventoryKpis> {
  const { rows: stock } = await client.query<{ value: string; active: number; low: number; out: number }>(
    `SELECT COALESCE(SUM(GREATEST(s.on_hand, 0) * p.unit_cost), 0) AS value,
            COUNT(*)::INTEGER AS active,
            COUNT(*) FILTER (WHERE s.on_hand > 0 AND s.on_hand <= p.reorder_point)::INTEGER AS low,
            COUNT(*) FILTER (WHERE s.on_hand <= 0)::INTEGER AS out
     FROM products p JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
     WHERE p.org_id = $1 AND p.active`,
    [orgId],
  );
  const { rows: orders } = await client.query<{ status: string; n: number; value: string }>(
    `SELECT o.status, COUNT(DISTINCT o.po_id)::INTEGER AS n, COALESCE(SUM(l.quantity * l.unit_cost), 0) AS value
     FROM purchase_orders o LEFT JOIN purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
     WHERE o.org_id = $1 AND o.status IN ('pending_approval', 'approved', 'sent')
     GROUP BY o.status`,
    [orgId],
  );
  const { rows: delivery } = await client.query<{ days: string | null }>(
    `SELECT AVG(EXTRACT(EPOCH FROM (received_at - sent_at)) / 86400) AS days
     FROM purchase_orders
     WHERE org_id = $1 AND status = 'received' AND sent_at IS NOT NULL AND received_at > now() - interval '90 days'`,
    [orgId],
  );
  const byStatus = (s: string) => orders.find((o) => o.status === s)?.n ?? 0;
  const days = delivery[0]?.days;
  return {
    stockValue: Math.round(Number(stock[0]?.value ?? 0) * 100) / 100,
    activeProducts: stock[0]?.active ?? 0,
    lowStock: stock[0]?.low ?? 0,
    outOfStock: stock[0]?.out ?? 0,
    openOrders: { pendingApproval: byStatus("pending_approval"), approved: byStatus("approved"), sent: byStatus("sent") },
    openOrderValue: Math.round(orders.reduce((sum, o) => sum + Number(o.value), 0) * 100) / 100,
    averageDeliveryDays: days == null ? null : Math.round(Number(days) * 10) / 10,
  };
}
