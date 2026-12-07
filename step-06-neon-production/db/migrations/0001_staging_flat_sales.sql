-- The flat spreadsheet Stockroom's customers actually hand over: one row
-- per order line, with every fact about the customer and the product
-- repeated on every line that mentions them. This is deliberately NOT a
-- good design — 0002 onward normalizes it to 1NF, 2NF and 3NF. Nothing in
-- this file is scoped to a company (org_id): it's a one-off teaching
-- fixture, loaded once and copied into real companies by a later seed
-- script, not itself a live business table.
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  order_line_id    BIGSERIAL PRIMARY KEY,
  order_id         TEXT NOT NULL,
  order_date       DATE NOT NULL,
  customer_name    TEXT NOT NULL,
  customer_email   TEXT NOT NULL,
  customer_city    TEXT NOT NULL,
  customer_phone   TEXT NOT NULL,
  -- Usually one product. A handful of rows below deliberately hold more
  -- than one product, comma-separated, in this single cell: a repeating
  -- group, and the 1NF violation the next migration fixes.
  product_name     TEXT NOT NULL,
  product_category TEXT NOT NULL,
  unit_price       NUMERIC(10, 2) NOT NULL,
  quantity         INTEGER NOT NULL
);

-- Generate a year of order lines: 10 customers x a rotating catalog of 12
-- products across 4 categories, spread across ~240 order lines.
WITH customers(customer_name, customer_email, customer_city, customer_phone) AS (
  VALUES
    ('Ali Traders', 'ali@alitraders.pk', 'Lahore', '+92-300-1110001'),
    ('Karachi Foods', 'orders@karachifoods.pk', 'Karachi', '+92-300-1110002'),
    ('Islamabad Mart', 'buy@islamabadmart.pk', 'Islamabad', '+92-300-1110003'),
    ('Faisalabad Textiles', 'sales@fsdtex.pk', 'Faisalabad', '+92-300-1110004'),
    ('Multan Distributors', 'info@multandist.pk', 'Multan', '+92-300-1110005'),
    ('Peshawar Traders', 'contact@peshawartraders.pk', 'Peshawar', '+92-300-1110006'),
    ('Quetta General Store', 'sales@quettagen.pk', 'Quetta', '+92-300-1110007'),
    ('Sialkot Exports', 'export@sialkotex.pk', 'Sialkot', '+92-300-1110008'),
    ('Rawalpindi Wholesale', 'orders@pindiws.pk', 'Rawalpindi', '+92-300-1110009'),
    ('Hyderabad Supplies', 'buy@hydsupplies.pk', 'Hyderabad', '+92-300-1110010')
),
products(product_name, product_category, unit_price) AS (
  VALUES
    ('Widget A', 'Hardware', 250.00),
    ('Widget B', 'Hardware', 180.00),
    ('Steel Bracket', 'Hardware', 95.00),
    ('Copper Wire 10m', 'Electrical', 420.00),
    ('LED Panel', 'Electrical', 1250.00),
    ('Extension Cord', 'Electrical', 300.00),
    ('Office Chair', 'Furniture', 6500.00),
    ('Desk Lamp', 'Furniture', 1100.00),
    ('Filing Cabinet', 'Furniture', 8200.00),
    ('Printer Paper (ream)', 'Stationery', 450.00),
    ('Ballpoint Pens (box)', 'Stationery', 120.00),
    ('Sticky Notes (pack)', 'Stationery', 90.00)
),
numbered_customers AS (
  SELECT customer_name, customer_email, customer_city, customer_phone,
         row_number() OVER () - 1 AS idx
  FROM customers
),
numbered_products AS (
  SELECT product_name, product_category, unit_price,
         row_number() OVER () - 1 AS idx
  FROM products
),
order_lines AS (
  SELECT
    gs AS line_no,
    'ORD-' || lpad(((gs - 1) / 3 + 1)::text, 5, '0') AS order_id,
    (DATE '2025-12-01' + ((gs * 29) % 365)) AS order_date,
    gs % 10 AS customer_idx,
    (gs * 7) % 12 AS product_idx,
    1 + (gs % 5) AS quantity
  FROM generate_series(1, 240) AS gs
)
INSERT INTO staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city, customer_phone,
   product_name, product_category, unit_price, quantity)
SELECT
  ol.order_id,
  ol.order_date,
  c.customer_name, c.customer_email, c.customer_city, c.customer_phone,
  p.product_name, p.product_category, p.unit_price,
  ol.quantity
FROM order_lines ol
JOIN numbered_customers c ON c.idx = ol.customer_idx
JOIN numbered_products p ON p.idx = ol.product_idx;

-- A customer with exactly one order line on record. Deleting this row
-- later (see NOTES.md's delete-anomaly demo) erases all knowledge that
-- Sukkur Traders is even a customer, since the flat table has nowhere
-- else to keep a customer's details once their only order line is gone.
INSERT INTO staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city, customer_phone,
   product_name, product_category, unit_price, quantity)
VALUES
  ('ORD-99999', '2026-11-20', 'Sukkur Traders', 'orders@sukkurtraders.pk', 'Sukkur',
   '+92-300-1110099', 'LED Panel', 'Electrical', 1250.00, 2);

-- Five rows deliberately combine two products into one cell: a repeating
-- group in a single cell, i.e. a 1NF violation, not a data-entry mistake —
-- this is what a real "multiple items, one line" spreadsheet row looks like.
UPDATE staging.flat_sales SET product_name = 'Widget A, Steel Bracket', product_category = 'Mixed' WHERE order_line_id = 10;
UPDATE staging.flat_sales SET product_name = 'LED Panel, Extension Cord', product_category = 'Mixed' WHERE order_line_id = 47;
UPDATE staging.flat_sales SET product_name = 'Office Chair, Desk Lamp', product_category = 'Mixed' WHERE order_line_id = 88;
UPDATE staging.flat_sales SET product_name = 'Printer Paper (ream), Ballpoint Pens (box)', product_category = 'Mixed' WHERE order_line_id = 133;
UPDATE staging.flat_sales SET product_name = 'Widget B, Copper Wire 10m', product_category = 'Mixed' WHERE order_line_id = 199;

-- An update anomaly, planted on purpose: Ali Traders moved to Islamabad,
-- but whoever recorded this one order line only updated that row's city —
-- every other row for Ali Traders still says "Lahore". There is no single
-- place that holds "Ali Traders' city", so the fact can and does drift.
UPDATE staging.flat_sales
SET customer_city = 'Islamabad'
WHERE order_line_id = (
  SELECT MIN(order_line_id) FROM staging.flat_sales WHERE customer_name = 'Ali Traders'
);
