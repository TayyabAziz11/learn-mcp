// Fixed, parameterized SQL for the sales read-only tools in index.ts.
// The model never sees or supplies SQL — it only ever picks a name from a
// Zod enum, and these literal query strings are the only thing that
// compiles into this file. Every normalized-table query is scoped by
// org_id, bound as a placeholder ($1) and never string-concatenated, so
// one company's data can never leak into another's answer.
import type { Client } from "pg";

export interface BusinessQuestion {
  description: string;
  sql: string;
}

export const BUSINESS_QUESTIONS = {
  monthly_revenue: {
    description:
      "Total revenue for each calendar month, as a plain list. For the same data as an interactive bar chart, use get_sales_summary with groupBy: \"month\" instead.",
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             SUM(oi.quantity * oi.unit_price) AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY month
      ORDER BY month`,
  },
  top_products_by_revenue: {
    description:
      "A quick top 5 products by revenue, as a plain list. For every product's revenue as an interactive bar chart, use get_sales_summary with groupBy: \"product\" instead.",
    sql: `
      SELECT p.name, SUM(oi.quantity * oi.unit_price) AS revenue
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
      GROUP BY p.name
      ORDER BY revenue DESC
      LIMIT 5`,
  },
  top_products_by_quantity: {
    description: "The 5 products with the most units sold.",
    sql: `
      SELECT p.name, SUM(oi.quantity) AS units_sold
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
      GROUP BY p.name
      ORDER BY units_sold DESC
      LIMIT 5`,
  },
  best_customers_by_revenue: {
    description:
      "A quick top 5 customers by revenue, as a plain list. For every customer's revenue as an interactive bar chart, use get_sales_summary with groupBy: \"customer\" instead.",
    sql: `
      SELECT c.name, SUM(oi.quantity * oi.unit_price) AS revenue
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = $1
      GROUP BY c.name
      ORDER BY revenue DESC
      LIMIT 5`,
  },
  revenue_by_category: {
    description: "Total revenue broken down by product category.",
    sql: `
      SELECT cat.name AS category, SUM(oi.quantity * oi.unit_price) AS revenue
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      WHERE oi.org_id = $1
      GROUP BY cat.name
      ORDER BY revenue DESC`,
  },
  average_order_value: {
    description: "The average total value of an order.",
    sql: `
      SELECT ROUND(AVG(order_total), 2) AS average_order_value
      FROM (
        SELECT o.order_id, SUM(oi.quantity * oi.unit_price) AS order_total
        FROM orders o
        JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1
        GROUP BY o.order_id
      ) totals`,
  },
  orders_per_customer: {
    description: "How many orders each customer has placed.",
    sql: `
      SELECT c.name, COUNT(o.order_id) AS orders
      FROM customers c
      LEFT JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      WHERE c.org_id = $1
      GROUP BY c.name
      ORDER BY orders DESC`,
  },
  recent_orders: {
    description: "The 10 most recent orders, with customer and order total.",
    sql: `
      SELECT o.order_id, o.order_date, c.name AS customer,
             SUM(oi.quantity * oi.unit_price) AS total
      FROM orders o
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.order_id, o.order_date, c.name
      ORDER BY o.order_date DESC
      LIMIT 10`,
  },
  customers_by_city: {
    description: "How many customers are in each city.",
    sql: `
      SELECT city, COUNT(*) AS customers
      FROM customers
      WHERE org_id = $1
      GROUP BY city
      ORDER BY customers DESC`,
  },
  slow_moving_products: {
    description: "The 5 products with the fewest units sold, including unsold ones.",
    sql: `
      SELECT p.name, COALESCE(SUM(oi.quantity), 0) AS units_sold
      FROM products p
      LEFT JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.name
      ORDER BY units_sold ASC
      LIMIT 5`,
  },
} satisfies Record<string, BusinessQuestion>;

export type BusinessQuestionName = keyof typeof BUSINESS_QUESTIONS;

export async function runBusinessQuestion(
  client: Client,
  question: BusinessQuestionName,
  orgId: string,
): Promise<Record<string, unknown>[]> {
  const { rows } = await client.query(BUSINESS_QUESTIONS[question].sql, [orgId]);
  return rows;
}

// --- list_orders -------------------------------------------------------
//
// Cursor-paginated rather than OFFSET-paginated: OFFSET re-scans and
// discards every earlier row on each page, which gets slower the deeper a
// caller pages, and can skip or repeat rows if an order is inserted
// between pages. A keyset cursor (the last row's order_date and order_id)
// has neither problem — it jumps straight to the next page and is stable
// under concurrent inserts.
export interface ListOrdersFilters {
  fromDate?: string;
  toDate?: string;
  customerId?: string;
  productId?: string;
}

export interface OrderLineProduct {
  productId: string;
  name: string;
}

export interface OrderSummaryRow {
  orderId: string;
  orderDate: string;
  customerId: string;
  customer: string;
  products: OrderLineProduct[];
  total: string;
}

const LIST_ORDERS_PAGE_SIZE = 20;

export async function listOrders(
  client: Client,
  orgId: string,
  filters: ListOrdersFilters,
  cursor: string | undefined,
): Promise<{ orders: OrderSummaryRow[]; nextCursor: string | null }> {
  // Every filter is an optional, independently-bound parameter — $1 is
  // always orgId, so the WHERE clause can grow without renumbering the
  // rest. The cursor is the last page's (order_date, order_id), encoded as
  // "<date>|<id>"; "< $cursorDate OR (= $cursorDate AND < $cursorId)" is
  // the standard keyset-pagination predicate for a (date DESC, id DESC)
  // sort.
  const params: unknown[] = [orgId];
  const conditions = ["o.org_id = $1"];

  if (filters.fromDate) {
    params.push(filters.fromDate);
    conditions.push(`o.order_date >= $${params.length}`);
  }
  if (filters.toDate) {
    params.push(filters.toDate);
    conditions.push(`o.order_date <= $${params.length}`);
  }
  if (filters.customerId) {
    params.push(filters.customerId);
    conditions.push(`o.customer_id = $${params.length}`);
  }
  if (filters.productId) {
    params.push(filters.productId);
    conditions.push(
      `EXISTS (SELECT 1 FROM order_items oi WHERE oi.org_id = o.org_id AND oi.order_id = o.order_id AND oi.product_id = $${params.length})`,
    );
  }
  if (cursor) {
    const [cursorDate, cursorId] = cursor.split("|");
    params.push(cursorDate, cursorId);
    conditions.push(
      `(o.order_date, o.order_id) < ($${params.length - 1}, $${params.length})`,
    );
  }

  params.push(LIST_ORDERS_PAGE_SIZE + 1);
  const limitParam = params.length;

  const { rows } = await client.query<{
    order_id: string;
    order_date: string;
    customer_id: string;
    customer: string;
    products: OrderLineProduct[];
    total: string;
  }>(
    `
    SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
           c.customer_id, c.name AS customer,
           json_agg(DISTINCT jsonb_build_object('productId', p.product_id, 'name', p.name)) AS products,
           SUM(oi.quantity * oi.unit_price) AS total
    FROM orders o
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE ${conditions.join(" AND ")}
    GROUP BY o.order_id, o.order_date, c.customer_id, c.name
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT $${limitParam}`,
    params,
  );

  const hasMore = rows.length > LIST_ORDERS_PAGE_SIZE;
  const page = hasMore ? rows.slice(0, LIST_ORDERS_PAGE_SIZE) : rows;
  const last = page[page.length - 1];
  return {
    orders: page.map((r) => ({
      orderId: r.order_id,
      orderDate: r.order_date,
      customerId: r.customer_id,
      customer: r.customer,
      products: r.products,
      total: r.total,
    })),
    nextCursor: hasMore && last ? `${last.order_date}|${last.order_id}` : null,
  };
}

// --- get_sales_summary ---------------------------------------------------
//
// Reuses the same revenue-by-group shape as BUSINESS_QUESTIONS'
// monthly_revenue / top_products_by_revenue / best_customers_by_revenue —
// one parameterized query per groupBy, so the model picks a group instead
// of a free-form SQL fragment.
export type SalesSummaryGroupBy = "month" | "product" | "customer";

const SALES_SUMMARY_SQL: Record<SalesSummaryGroupBy, string> = {
  month: BUSINESS_QUESTIONS.monthly_revenue.sql,
  product: `
    SELECT p.name AS label, SUM(oi.quantity * oi.unit_price) AS revenue
    FROM order_items oi
    JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE oi.org_id = $1
    GROUP BY p.name
    ORDER BY revenue DESC`,
  customer: `
    SELECT c.name AS label, SUM(oi.quantity * oi.unit_price) AS revenue
    FROM order_items oi
    JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE o.org_id = $1
    GROUP BY c.name
    ORDER BY revenue DESC`,
};

export async function getSalesSummary(
  client: Client,
  orgId: string,
  groupBy: SalesSummaryGroupBy,
): Promise<Record<string, unknown>[]> {
  const { rows } = await client.query(SALES_SUMMARY_SQL[groupBy], [orgId]);
  return rows;
}

// --- Headline numbers (get_sales_kpis, step 19) ---------------------
//
// One query for the KPI cards: revenue, order count, average order value
// and active customers for the period containing `asOf` and the period
// before it. `period` reaches SQL only as a bound value that the tool's
// Zod enum has already limited to month, quarter or year, which are all
// valid date_trunc units. The period's length is bound separately ($4),
// because interval syntax has no "quarter" unit ("1 quarter" is rejected).
export type KpiPeriod = "month" | "quarter" | "year";

const PERIOD_LENGTH: Record<KpiPeriod, string> = { month: "1 month", quarter: "3 months", year: "1 year" };

export interface PeriodKpis {
  from: string;
  to: string;
  revenue: number;
  orders: number;
  averageOrderValue: number;
  activeCustomers: number;
}

const SALES_KPIS_SQL = `
  WITH bounds AS (
    SELECT
      date_trunc($2, $3::date)::date                                     AS cur_from,
      (date_trunc($2, $3::date) + $4::interval - interval '1 day')::date AS cur_to,
      (date_trunc($2, $3::date) - $4::interval)::date                    AS prev_from,
      (date_trunc($2, $3::date) - interval '1 day')::date                AS prev_to
  ),
  order_totals AS (
    SELECT o.order_id, o.order_date, o.customer_id, SUM(oi.quantity * oi.unit_price) AS total
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    CROSS JOIN bounds b
    WHERE o.org_id = $1
      AND o.order_date BETWEEN b.prev_from AND b.cur_to
    GROUP BY o.order_id, o.order_date, o.customer_id
  )
  SELECT
    p.which,
    p.from_date::text                         AS from_date,
    p.to_date::text                           AS to_date,
    COALESCE(SUM(t.total), 0)::float8         AS revenue,
    COUNT(t.order_id)::int                    AS orders,
    COUNT(DISTINCT t.customer_id)::int        AS active_customers
  FROM bounds b
  CROSS JOIN LATERAL (VALUES
    ('current',  b.cur_from,  b.cur_to),
    ('previous', b.prev_from, b.prev_to)
  ) AS p(which, from_date, to_date)
  LEFT JOIN order_totals t ON t.order_date BETWEEN p.from_date AND p.to_date
  GROUP BY p.which, p.from_date, p.to_date`;

interface KpiRow {
  which: "current" | "previous";
  from_date: string;
  to_date: string;
  revenue: number;
  orders: number;
  active_customers: number;
}

function toPeriodKpis(row: KpiRow): PeriodKpis {
  return {
    from: row.from_date,
    to: row.to_date,
    revenue: Math.round(row.revenue * 100) / 100,
    orders: row.orders,
    averageOrderValue: row.orders === 0 ? 0 : Math.round((row.revenue / row.orders) * 100) / 100,
    activeCustomers: row.active_customers,
  };
}

export async function getSalesKpis(
  client: Client,
  orgId: string,
  period: KpiPeriod,
  asOf: string,
): Promise<{ current: PeriodKpis; previous: PeriodKpis }> {
  const { rows } = await client.query<KpiRow>(SALES_KPIS_SQL, [orgId, period, asOf, PERIOD_LENGTH[period]]);
  const current = rows.find((r) => r.which === "current");
  const previous = rows.find((r) => r.which === "previous");
  if (!current || !previous) throw new Error("getSalesKpis: expected a current and a previous row");
  return { current: toPeriodKpis(current), previous: toPeriodKpis(previous) };
}

// --- Flat-vs-normalized design comparisons --------------------------
//
// staging.flat_sales is a shared teaching fixture, not scoped to any one
// company — it's the original spreadsheet every company's sample data
// was seeded from (see scripts/seed-company.ts). Each comparison runs one
// query against it and the equivalent query against the caller's own
// normalized tables, side by side, so the anomaly is visible in the
// output rather than just asserted.
export interface DesignComparison {
  description: string;
  explanation: string;
  flatSql: string;
  normalizedSql: string;
}

export const DESIGN_COMPARISONS = {
  customer_city_consistency: {
    description:
      "Every city on file for each customer, in the flat spreadsheet versus the normalized customers table.",
    explanation:
      "The flat spreadsheet can disagree with itself about a customer's city, because the city is copied onto every order line separately. The normalized customers table stores a customer's city exactly once, so there is only ever one answer.",
    flatSql: `
      SELECT customer_name, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities_on_file
      FROM staging.flat_sales
      GROUP BY customer_name
      HAVING count(DISTINCT customer_city) > 1`,
    normalizedSql: `
      SELECT name AS customer_name, city
      FROM customers
      WHERE org_id = $1
      ORDER BY name`,
  },
  product_category_accuracy: {
    description:
      "Order lines where the flat spreadsheet's product category is meaningless, versus the real category the normalized tables record.",
    explanation:
      "Whenever a flat-spreadsheet row held more than one product, it could only record one category for the whole row, so it used a placeholder, \"Mixed\", which isn't a real category. The normalized design can't do that: every order_items row points at exactly one product, and that product has exactly one real category.",
    flatSql: `
      SELECT order_id, product_name, product_category
      FROM staging.flat_sales
      WHERE product_category = 'Mixed'
      ORDER BY order_id`,
    normalizedSql: `
      SELECT o.order_id, p.name AS product_name, cat.name AS category
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      WHERE o.org_id = $1
        AND o.order_id IN (SELECT order_id FROM staging.flat_sales WHERE product_category = 'Mixed')
      ORDER BY o.order_id, product_name`,
  },
  revenue_totals: {
    description:
      "Total revenue computed from the flat spreadsheet versus from the normalized order_items table.",
    explanation:
      "These totals do not match, and the gap is itself the anomaly: a flat row that crammed two products into one cell could only record a single price for the whole row, so the spreadsheet undercounts revenue on every one of those rows. The normalized design prices each product on its own order_items row, so its total reflects what was actually sold.",
    flatSql: `SELECT ROUND(SUM(quantity * unit_price), 2) AS total_revenue FROM staging.flat_sales`,
    normalizedSql: `
      SELECT ROUND(SUM(oi.quantity * oi.unit_price), 2) AS total_revenue
      FROM order_items oi
      WHERE oi.org_id = $1`,
  },
} satisfies Record<string, DesignComparison>;

export type DesignComparisonName = keyof typeof DESIGN_COMPARISONS;

export async function runDesignComparison(
  client: Client,
  comparison: DesignComparisonName,
  orgId: string,
): Promise<{ flat: Record<string, unknown>[]; normalized: Record<string, unknown>[] }> {
  const def = DESIGN_COMPARISONS[comparison];
  const [flat, normalized] = await Promise.all([
    client.query(def.flatSql),
    client.query(def.normalizedSql, [orgId]),
  ]);
  return { flat: flat.rows, normalized: normalized.rows };
}
