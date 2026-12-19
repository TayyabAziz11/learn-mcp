-- First normal form: each cell holds one value, no repeating groups.
-- Five rows in staging.flat_sales hold more than one product in a single
-- product_name cell (e.g. "Widget A, Steel Bracket") — a repeating group
-- in one column. This migration explodes each such row into one row per
-- product, looking up that product's real category and price (the
-- combined rows were marked "Mixed", which was never a real category).
--
-- Everything else about this table is still flat and will stay that way
-- until the 2NF and 3NF migrations that follow.
CREATE TABLE staging.flat_sales_1nf AS
WITH catalog(product_name, product_category, unit_price) AS (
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
exploded AS (
  SELECT
    f.order_line_id,
    f.order_id, f.order_date,
    f.customer_name, f.customer_email, f.customer_city, f.customer_phone,
    trim(p) AS product_name,
    f.quantity
  FROM staging.flat_sales f,
       unnest(string_to_array(f.product_name, ',')) AS p
)
SELECT
  row_number() OVER (ORDER BY e.order_line_id, e.product_name) AS order_line_id,
  e.order_id, e.order_date,
  e.customer_name, e.customer_email, e.customer_city, e.customer_phone,
  c.product_name, c.product_category, c.unit_price,
  e.quantity
FROM exploded e
JOIN catalog c ON c.product_name = e.product_name;

ALTER TABLE staging.flat_sales_1nf ADD PRIMARY KEY (order_line_id);
