// The data layer for purchase orders: plain functions taking a client
// already scoped to one company by forTenant. The order's life is a small
// state machine, and every change goes through transition() below, so an
// order can only move along these arrows:
//
//   pending_approval ──approve──▶ approved ──send──▶ sent ──receive──▶ received
//          │                         │                 │
//          └──reject──▶ rejected     └──cancel──▶ cancelled ◀──cancel──┘
//          └──cancel──▶ cancelled
//
// Each change is an UPDATE ... WHERE status = <the state it moves from>, so
// two people (or a person and the Workflow) acting at once can't both move
// the same order: the second finds nothing to update and is told why.
import type { Client } from "pg";
import { InventoryError } from "./inventory";

export type PoStatus = "pending_approval" | "approved" | "sent" | "received" | "rejected" | "cancelled";

export const OPEN_STATUSES: readonly PoStatus[] = ["pending_approval", "approved", "sent"];

export interface PoLine {
  lineNo: number;
  sku: string;
  name: string;
  quantity: number;
  unitCost: number;
  lineTotal: number;
}

export interface PurchaseOrder {
  poNumber: string;
  supplierName: string;
  status: PoStatus;
  total: number;
  lineCount: number;
  createdAt: string;
  decidedAt: string | null;
  sentAt: string | null;
  receivedAt: string | null;
  decisionNote: string | null;
  notes: string | null;
  remindersSent: number;
}

export interface PurchaseOrderDetail extends PurchaseOrder {
  lines: PoLine[];
  /** For the purchase-order card: what has happened so far, in order. */
  timeline: Array<{ step: "submitted" | "approved" | "rejected" | "sent" | "received" | "cancelled"; at: string }>;
}

/** "PO-000042" from 42, and back. People and the model use the label. */
export function poLabel(n: number): string {
  return `PO-${String(n).padStart(6, "0")}`;
}

export function poNumberFromLabel(label: string): number {
  const match = /^(?:PO-?)?0*(\d{1,9})$/i.exec(label.trim());
  if (!match) throw new InventoryError(`"${label}" isn't a purchase-order number. They look like PO-000042.`);
  return Number(match[1]);
}

interface PoDbRow {
  po_id: string;
  po_number: number;
  supplier_name: string;
  status: PoStatus;
  total: string;
  line_count: number;
  created_at: Date;
  decided_at: Date | null;
  sent_at: Date | null;
  received_at: Date | null;
  decision_note: string | null;
  notes: string | null;
  reminders_sent: number;
}

const PO_SELECT = `
  SELECT o.po_id, o.po_number, s.name AS supplier_name, o.status, o.created_at, o.decided_at, o.sent_at, o.received_at,
         o.decision_note, o.notes, o.reminders_sent,
         COALESCE((SELECT SUM(l.quantity * l.unit_cost) FROM purchase_order_lines l WHERE l.org_id = o.org_id AND l.po_id = o.po_id), 0) AS total,
         (SELECT COUNT(*)::INTEGER FROM purchase_order_lines l WHERE l.org_id = o.org_id AND l.po_id = o.po_id) AS line_count
  FROM purchase_orders o
  JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id`;

function iso(d: Date | null): string | null {
  return d ? d.toISOString() : null;
}

function toPurchaseOrder(r: PoDbRow): PurchaseOrder {
  return {
    poNumber: poLabel(r.po_number),
    supplierName: r.supplier_name,
    status: r.status,
    total: Math.round(Number(r.total) * 100) / 100,
    lineCount: r.line_count,
    createdAt: r.created_at.toISOString(),
    decidedAt: iso(r.decided_at),
    sentAt: iso(r.sent_at),
    receivedAt: iso(r.received_at),
    decisionNote: r.decision_note,
    notes: r.notes,
    remindersSent: r.reminders_sent,
  };
}

export async function listPurchaseOrders(
  client: Client,
  orgId: string,
  opts: { status?: PoStatus | "open"; supplierName?: string; limit: number; offset: number },
): Promise<{ rows: PurchaseOrder[]; total: number }> {
  const conditions = ["o.org_id = $1"];
  const params: unknown[] = [orgId];
  if (opts.status === "open") {
    params.push(OPEN_STATUSES);
    conditions.push(`o.status = ANY($${params.length})`);
  } else if (opts.status) {
    params.push(opts.status);
    conditions.push(`o.status = $${params.length}`);
  }
  if (opts.supplierName) {
    params.push(opts.supplierName);
    conditions.push(`lower(s.name) = lower($${params.length})`);
  }
  const where = conditions.join(" AND ");
  const { rows: countRows } = await client.query<{ n: number }>(
    `SELECT COUNT(*)::INTEGER AS n FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id WHERE ${where}`,
    params,
  );
  params.push(opts.limit, opts.offset);
  const { rows } = await client.query<PoDbRow>(
    `${PO_SELECT} WHERE ${where} ORDER BY o.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return { rows: rows.map(toPurchaseOrder), total: countRows[0]?.n ?? 0 };
}

async function findPo(client: Client, orgId: string, poNumber: number, opts: { lock?: boolean } = {}): Promise<PoDbRow> {
  // FOR UPDATE OF o: lock only the order row, not the supplier it joins.
  const { rows } = await client.query<PoDbRow>(
    `${PO_SELECT} WHERE o.org_id = $1 AND o.po_number = $2${opts.lock ? " FOR UPDATE OF o" : ""}`,
    [orgId, poNumber],
  );
  if (!rows[0]) {
    throw new InventoryError(`No purchase order ${poLabel(poNumber)} in your company. Use list_purchase_orders to find it.`);
  }
  return rows[0];
}

export async function getPurchaseOrder(client: Client, orgId: string, poNumber: number): Promise<PurchaseOrderDetail> {
  const row = await findPo(client, orgId, poNumber);
  const { rows: lines } = await client.query<{ line_no: number; sku: string; name: string; quantity: number; unit_cost: string }>(
    `SELECT l.line_no, p.sku, p.name, l.quantity, l.unit_cost
     FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
     WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY l.line_no`,
    [orgId, row.po_id],
  );
  const po = toPurchaseOrder(row);
  const timeline: PurchaseOrderDetail["timeline"] = [{ step: "submitted", at: po.createdAt }];
  if (po.decidedAt) timeline.push({ step: po.status === "rejected" ? "rejected" : "approved", at: po.decidedAt });
  if (po.sentAt) timeline.push({ step: "sent", at: po.sentAt });
  if (po.receivedAt) timeline.push({ step: "received", at: po.receivedAt });
  if (po.status === "cancelled") timeline.push({ step: "cancelled", at: po.decidedAt ?? po.createdAt });
  return {
    ...po,
    lines: lines.map((l) => ({
      lineNo: l.line_no,
      sku: l.sku,
      name: l.name,
      quantity: l.quantity,
      unitCost: Number(l.unit_cost),
      lineTotal: Math.round(l.quantity * Number(l.unit_cost) * 100) / 100,
    })),
    timeline,
  };
}

export interface NewPurchaseOrder {
  supplierName: string;
  lines: Array<{ sku: string; quantity: number; unitCost?: number }>;
  notes?: string;
  /** The draft it came from: the same draft submitted twice makes one order. */
  draftId?: string;
}

/**
 * Creates an order in pending_approval. Each line's cost is the product's
 * current unit cost unless one is given. Returns the order and whether it
 * is new (false when this draft was already submitted).
 */
export async function createPurchaseOrder(
  client: Client,
  orgId: string,
  userId: string,
  input: NewPurchaseOrder,
): Promise<{ po: PurchaseOrderDetail; poId: string; isNew: boolean }> {
  if (input.lines.length === 0) throw new InventoryError("A purchase order needs at least one line.");
  if (input.draftId) {
    const { rows } = await client.query<{ po_number: number; po_id: string }>(
      "SELECT po_number, po_id FROM purchase_orders WHERE org_id = $1 AND draft_id = $2",
      [orgId, input.draftId],
    );
    if (rows[0]) return { po: await getPurchaseOrder(client, orgId, rows[0].po_number), poId: rows[0].po_id, isNew: false };
  }
  const { rows: supplierRows } = await client.query<{ supplier_id: string }>(
    "SELECT supplier_id FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)",
    [orgId, input.supplierName],
  );
  const supplierId = supplierRows[0]?.supplier_id;
  if (!supplierId) throw new InventoryError(`No supplier named "${input.supplierName}" in your company. Use list_suppliers to see their names.`);

  const lines: Array<{ productId: string; quantity: number; unitCost: number }> = [];
  const seen = new Set<string>();
  for (const line of input.lines) {
    const { rows } = await client.query<{ product_id: string; unit_cost: string; active: boolean }>(
      "SELECT product_id, unit_cost, active FROM products WHERE org_id = $1 AND lower(sku) = lower($2)",
      [orgId, line.sku],
    );
    const product = rows[0];
    if (!product) throw new InventoryError(`No product with SKU "${line.sku}" in your company. Use show_stock to search by name.`);
    if (!product.active) throw new InventoryError(`${line.sku} is no longer stocked. Reactivate it with update_product first.`);
    if (seen.has(product.product_id)) throw new InventoryError(`${line.sku} appears twice. Put it on one line with the total quantity.`);
    seen.add(product.product_id);
    lines.push({ productId: product.product_id, quantity: line.quantity, unitCost: line.unitCost ?? Number(product.unit_cost) });
  }

  // Numbers are per company and gap-free enough for people: take a
  // transaction-scoped lock on this company's numbering so two orders
  // submitted at once can't both take the same number.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('po_number:' || $1))", [orgId]);
  const { rows: next } = await client.query<{ n: number }>(
    "SELECT COALESCE(MAX(po_number), 0) + 1 AS n FROM purchase_orders WHERE org_id = $1",
    [orgId],
  );
  const poNumber = next[0]!.n;
  const { rows: inserted } = await client.query<{ po_id: string }>(
    `INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, created_by, notes, draft_id)
     VALUES ($1, $2, $3, 'pending_approval', $4, $5, $6) RETURNING po_id`,
    [orgId, poNumber, supplierId, userId, input.notes ?? null, input.draftId ?? null],
  );
  const poId = inserted[0]!.po_id;
  for (const [i, line] of lines.entries()) {
    await client.query(
      "INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)",
      [orgId, poId, i + 1, line.productId, line.quantity, line.unitCost],
    );
  }
  return { po: await getPurchaseOrder(client, orgId, poNumber), poId, isNew: true };
}

type Transition = "approve" | "reject" | "send" | "receive" | "cancel";

const FROM: Record<Transition, readonly PoStatus[]> = {
  approve: ["pending_approval"],
  reject: ["pending_approval"],
  send: ["approved"],
  receive: ["sent"],
  cancel: ["pending_approval", "approved", "sent"],
};

const TO: Record<Transition, PoStatus> = {
  approve: "approved",
  reject: "rejected",
  send: "sent",
  receive: "received",
  cancel: "cancelled",
};

/**
 * Why an order in `status` can't take `action`, or null if it can. The
 * decision tools ask this before showing a confirmation card (the ChatGPT
 * eval found a card asking to reject an order that was already approved,
 * which no confirmation could ever complete), and transition() asks it
 * again under the row lock, because the status can change in between.
 */
export function transitionRefusal(poNumber: number, status: PoStatus, action: Transition): string | null {
  if (FROM[action].includes(status)) return null;
  return `${poLabel(poNumber)} is ${status.replace("_", " ")}, so it can't be ${TO[action]}. Use get_purchase_order to see where it stands.`;
}

/**
 * Moves an order along one arrow of the state machine, or explains why it
 * can't. `actorId` is the user (or "service:po-workflow") making the change.
 * Receiving also records a receipt movement for every line, in the same
 * transaction, keyed so a retried receive can't add the stock twice.
 */
export async function transition(
  client: Client,
  orgId: string,
  poNumber: number,
  action: Transition,
  actorId: string,
  note?: string,
): Promise<PurchaseOrderDetail> {
  const row = await findPo(client, orgId, poNumber, { lock: true });
  const refusal = transitionRefusal(poNumber, row.status, action);
  if (refusal) throw new InventoryError(refusal);
  const stamp: Record<Transition, string> = {
    approve: "decided_at = now(), decided_by = $3, decision_note = $4",
    reject: "decided_at = now(), decided_by = $3, decision_note = $4",
    send: "sent_at = now()",
    receive: "received_at = now()",
    cancel: "decided_at = now(), decided_by = $3, decision_note = $4",
  };
  const params: unknown[] = [orgId, row.po_id];
  if (action === "approve" || action === "reject" || action === "cancel") params.push(actorId, note ?? null);
  await client.query(`UPDATE purchase_orders SET status = '${TO[action]}', ${stamp[action]} WHERE org_id = $1 AND po_id = $2`, params);

  if (action === "receive") {
    const { rows: lines } = await client.query<{ line_no: number; product_id: string; quantity: number }>(
      "SELECT line_no, product_id, quantity FROM purchase_order_lines WHERE org_id = $1 AND po_id = $2",
      [orgId, row.po_id],
    );
    for (const line of lines) {
      await client.query(
        `INSERT INTO stock_movements (org_id, product_id, quantity, kind, reference, created_by, idempotency_key)
         VALUES ($1, $2, $3, 'receipt', $4, $5, $6)
         ON CONFLICT (org_id, idempotency_key) DO NOTHING`,
        [orgId, line.product_id, line.quantity, poLabel(poNumber), actorId, `po:${row.po_id}:line:${line.line_no}`],
      );
    }
  }
  return getPurchaseOrder(client, orgId, poNumber);
}

/** What the approval Workflow needs to decide its next step: read fresh
 * from Neon every time, never trusted from an event's payload. */
export interface PoState {
  poId: string;
  status: PoStatus;
  total: number;
  createdBy: string;
  decidedBy: string | null;
}

export async function getPoState(client: Client, orgId: string, poNumber: number): Promise<PoState> {
  const row = await findPo(client, orgId, poNumber);
  const { rows } = await client.query<{ created_by: string; decided_by: string | null }>(
    "SELECT created_by, decided_by FROM purchase_orders WHERE org_id = $1 AND po_id = $2",
    [orgId, row.po_id],
  );
  return { poId: row.po_id, status: row.status, total: Math.round(Number(row.total) * 100) / 100, createdBy: rows[0]!.created_by, decidedBy: rows[0]!.decided_by };
}

/** Links an order to the Workflow run that drives it. */
export async function setWorkflowInstance(client: Client, orgId: string, poId: string, instanceId: string): Promise<void> {
  await client.query("UPDATE purchase_orders SET workflow_instance_id = $3 WHERE org_id = $1 AND po_id = $2", [orgId, poId, instanceId]);
}

export interface DraftView {
  draftId: string;
  supplierName: string;
  lines: Array<{ sku: string; name: string; quantity: number; unitCost: number; lineTotal: number }>;
  total: number;
}

/** Prices a draft's lines from the products' current costs, in the draft's
 * order. A SKU that has since been removed or deactivated is reported, so
 * the person can take it off instead of meeting the error at submit. */
export async function priceDraft(
  client: Client,
  orgId: string,
  draft: { draftId: string; supplierName: string; lines: Array<{ sku: string; quantity: number }> },
): Promise<{ view: DraftView; unavailable: string[] }> {
  const { rows } = await client.query<{ sku: string; name: string; unit_cost: string }>(
    "SELECT sku, name, unit_cost FROM products WHERE org_id = $1 AND active AND lower(sku) = ANY($2)",
    [orgId, draft.lines.map((l) => l.sku.toLowerCase())],
  );
  const bySku = new Map(rows.map((r) => [r.sku.toLowerCase(), r]));
  const lines: DraftView["lines"] = [];
  const unavailable: string[] = [];
  for (const l of draft.lines) {
    const p = bySku.get(l.sku.toLowerCase());
    if (!p) {
      unavailable.push(l.sku);
      continue;
    }
    const unitCost = Number(p.unit_cost);
    lines.push({ sku: p.sku, name: p.name, quantity: l.quantity, unitCost, lineTotal: Math.round(l.quantity * unitCost * 100) / 100 });
  }
  const total = Math.round(lines.reduce((s, l) => s + l.lineTotal, 0) * 100) / 100;
  return { view: { draftId: draft.draftId, supplierName: draft.supplierName, lines, total }, unavailable };
}

/** Checks SKUs exist and are stocked in the company, before they go on a
 * draft, and returns each one's canonical spelling. */
export async function checkDraftSkus(client: Client, orgId: string, skus: string[]): Promise<Map<string, string>> {
  const { rows } = await client.query<{ sku: string; active: boolean }>(
    "SELECT sku, active FROM products WHERE org_id = $1 AND lower(sku) = ANY($2)",
    [orgId, skus.map((s) => s.toLowerCase())],
  );
  const found = new Map(rows.map((r) => [r.sku.toLowerCase(), r]));
  const canonical = new Map<string, string>();
  for (const sku of skus) {
    const p = found.get(sku.toLowerCase());
    if (!p) throw new InventoryError(`No product with SKU "${sku}" in your company. Use show_stock to search by name.`);
    if (!p.active) throw new InventoryError(`${p.sku} is no longer stocked. Reactivate it with update_product first.`);
    canonical.set(sku.toLowerCase(), p.sku);
  }
  return canonical;
}

export async function supplierExists(client: Client, orgId: string, name: string): Promise<string> {
  const { rows } = await client.query<{ name: string }>("SELECT name FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, name]);
  if (!rows[0]) throw new InventoryError(`No supplier named "${name}" in your company. Use list_suppliers to see their names.`);
  return rows[0].name;
}

/** Notes that a reminder was sent for an order still waiting. */
export async function recordReminder(client: Client, orgId: string, poNumber: number): Promise<void> {
  await client.query(
    "UPDATE purchase_orders SET reminders_sent = reminders_sent + 1, last_reminder_at = now() WHERE org_id = $1 AND po_number = $2",
    [orgId, poNumber],
  );
}
