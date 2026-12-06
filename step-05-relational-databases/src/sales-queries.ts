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
    description: "Total revenue for each calendar month.",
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
    description: "The 5 products that have earned the most revenue.",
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
    description: "The 5 customers who have spent the most.",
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
