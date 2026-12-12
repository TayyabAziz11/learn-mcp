// Fixed, parameterized SQL for the generate_sales_report Workflow
// (src/sales-report-workflow.ts). Mirrors src/sales-queries.ts's style: the
// model never supplies SQL, every query is scoped by org_id and bound as a
// placeholder, and reads use the same keyset-pagination predicate as
// listOrders ((order_date, order_id) < cursor) rather than OFFSET.
import type { Client } from "pg";

const REPORT_PAGE_SIZE_DEFAULT = 500;

export interface OrderPageResult {
  partial: PartialTotals;
  nextCursor: string | null;
}

// Plain objects, not Maps — a Workflow step's return value must be JSON
// serializable, since it's saved as the step's durable result.
export interface PartialTotals {
  byMonth: Record<string, number>;
  byProduct: Record<string, number>;
  byCustomer: Record<string, number>;
}

function emptyTotals(): PartialTotals {
  return { byMonth: {}, byProduct: {}, byCustomer: {} };
}

function add(totals: Record<string, number>, key: string, amount: number): void {
  totals[key] = (totals[key] ?? 0) + amount;
}

// Reads one page of a year's orders, oldest-page-last (DESC, matching
// listOrders), and returns that page's own partial sums rather than raw
// rows — keeps each Workflow step's saved output small. Called from inside
// a step.do callback only; never floating loose in the Workflow's run().
export async function readOrderPage(
  client: Client,
  orgId: string,
  year: number,
  cursor: string | null,
  pageSize: number = REPORT_PAGE_SIZE_DEFAULT,
): Promise<OrderPageResult> {
  const params: unknown[] = [orgId, `${year}-01-01`, `${year + 1}-01-01`];
  const conditions = ["o.org_id = $1", "o.order_date >= $2", "o.order_date < $3"];

  if (cursor) {
    const [cursorDate, cursorId] = cursor.split("|");
    params.push(cursorDate, cursorId);
    conditions.push(`(o.order_date, o.order_id) < ($${params.length - 1}, $${params.length})`);
  }

  params.push(pageSize + 1);
  const limitParam = params.length;

  const { rows } = await client.query<{
    order_id: string;
    order_date: string;
    customer: string;
    lines: { product: string; revenue: string }[];
    order_total: string;
  }>(
    `
    SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer,
           json_agg(jsonb_build_object('product', p.name, 'revenue', oi.quantity * oi.unit_price)) AS lines,
           SUM(oi.quantity * oi.unit_price) AS order_total
    FROM orders o
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE ${conditions.join(" AND ")}
    GROUP BY o.order_id, o.order_date, c.name
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT $${limitParam}`,
    params,
  );

  const hasMore = rows.length > pageSize;
  const page = hasMore ? rows.slice(0, pageSize) : rows;
  const last = page[page.length - 1];

  const partial = emptyTotals();
  for (const row of page) {
    const month = row.order_date.slice(0, 7); // "YYYY-MM"
    add(partial.byMonth, month, Number(row.order_total));
    add(partial.byCustomer, row.customer, Number(row.order_total));
    for (const line of row.lines) {
      add(partial.byProduct, line.product, Number(line.revenue));
    }
  }

  return {
    partial,
    nextCursor: hasMore && last ? `${last.order_date}|${last.order_id}` : null,
  };
}

// Pure, in-memory merge — called from the Workflow's run() between step.do
// calls, never inside one. Safe because it only combines numbers already
// returned by completed (and therefore cached) steps; it has no I/O of its
// own, so re-running it on replay is harmless.
export function mergeInto(totals: PartialTotals, page: PartialTotals): void {
  for (const [key, value] of Object.entries(page.byMonth)) add(totals.byMonth, key, value);
  for (const [key, value] of Object.entries(page.byProduct)) add(totals.byProduct, key, value);
  for (const [key, value] of Object.entries(page.byCustomer)) add(totals.byCustomer, key, value);
}

export interface ReportSummary {
  byMonth: { label: string; revenue: number }[];
  byProduct: { label: string; revenue: number }[];
  byCustomer: { label: string; revenue: number }[];
}

function toSortedList(totals: Record<string, number>): { label: string; revenue: number }[] {
  return Object.entries(totals)
    .map(([label, revenue]) => ({ label, revenue: Math.round(revenue * 100) / 100 }))
    .sort((a, b) => b.revenue - a.revenue);
}

export function finalizeTotals(totals: PartialTotals): ReportSummary {
  return {
    byMonth: toSortedList(totals.byMonth).sort((a, b) => a.label.localeCompare(b.label)),
    byProduct: toSortedList(totals.byProduct),
    byCustomer: toSortedList(totals.byCustomer),
  };
}

// Idempotent: re-running this step after a retry overwrites the same row
// with the same value, rather than double-adding.
export async function saveReportSummary(
  client: Client,
  orgId: string,
  reportId: string,
  summary: ReportSummary,
): Promise<void> {
  await client.query(
    `UPDATE sales_reports SET summary = $1, status = 'waiting_approval', progress_message = 'waiting for a company admin to approve the report', updated_at = now()
     WHERE org_id = $2 AND report_id = $3`,
    [JSON.stringify(summary), orgId, reportId],
  );
}

export async function refuseReport(
  client: Client,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE sales_reports SET status = 'refused', refused_reason = $1, finished_at = now(), updated_at = now()
     WHERE org_id = $2 AND report_id = $3`,
    [reason, orgId, reportId],
  );
}

// Distinct from refuseReport: a declined or expired confirmation, or an
// explicit tasks/cancel, is this company's/user's own choice, not the
// server refusing the run on authority grounds — task.ts maps this status
// to the Tasks extension's "cancelled", refused_reason to "failed".
export async function cancelReport(
  client: Client,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE sales_reports SET status = 'cancelled', refused_reason = $1, finished_at = now(), updated_at = now()
     WHERE org_id = $2 AND report_id = $3`,
    [reason, orgId, reportId],
  );
}

export async function publishReport(
  client: Client,
  orgId: string,
  reportId: string,
  approvedByUserId: string,
): Promise<void> {
  await client.query(
    `UPDATE sales_reports SET status = 'published', approved_by_user_id = $1, finished_at = now(), updated_at = now()
     WHERE org_id = $2 AND report_id = $3`,
    [approvedByUserId, orgId, reportId],
  );
}

// Written at the start of the confirmation gate, before the Workflow waits
// for the client's tasks/update answer — this is what tasks/get's
// "input_required" result and the TaskStatus widget show while it waits.
export async function markWaitingConfirmation(
  client: Client,
  orgId: string,
  reportId: string,
  message: string,
): Promise<void> {
  await client.query(
    `UPDATE sales_reports SET status = 'waiting_confirmation', progress_message = $1, updated_at = now()
     WHERE org_id = $2 AND report_id = $3`,
    [message, orgId, reportId],
  );
}

// A lightweight progress line, written between step.do calls that don't
// otherwise change status — e.g. "reading 2026, page 3". Never changes
// status, so a retry replaying an earlier step's progress line after a
// later one already landed is harmless (the Workflow always calls these
// in order, and the column is purely informational).
export async function markProgress(
  client: Client,
  orgId: string,
  reportId: string,
  message: string,
): Promise<void> {
  await client.query(`UPDATE sales_reports SET progress_message = $1, updated_at = now() WHERE org_id = $2 AND report_id = $3`, [
    message,
    orgId,
    reportId,
  ]);
}
