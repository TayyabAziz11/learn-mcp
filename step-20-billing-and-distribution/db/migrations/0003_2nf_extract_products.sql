-- Second normal form: every non-key column depends on the WHOLE key, not
-- just part of it. If we gave staging.flat_sales_1nf the natural composite
-- key (order_id, product_name), then product_category and unit_price
-- depend only on product_name — part of that key — never on order_id too.
-- That's a 2NF violation: a partial-key dependency.
--
-- This migration extracts products (and their categories) into their own
-- tables, each scoped per company (org_id in every key, matching every
-- other business table from step 4 on), so a product's category and
-- catalog price are stored exactly once, not once per order line.
--
-- Customer details (name/email/city/phone) are still duplicated on every
-- order line at this point — that's a 3NF violation, fixed next.
CREATE TABLE categories (
  org_id      TEXT NOT NULL,
  category_id UUID NOT NULL DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      TEXT NOT NULL,
  product_id  UUID NOT NULL DEFAULT gen_random_uuid(),
  category_id UUID NOT NULL,
  name        TEXT NOT NULL,
  price       NUMERIC(10, 2) NOT NULL CHECK (price > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

-- Seed both tables from the 1NF staging data, under the 'demo' company.
-- A later seed script (0005) copies this into the signed-in user's own
-- company.
INSERT INTO categories (org_id, name)
SELECT DISTINCT 'demo', product_category FROM staging.flat_sales_1nf;

INSERT INTO products (org_id, category_id, name, price)
SELECT DISTINCT ON (f.product_name)
  'demo', cat.category_id, f.product_name, f.unit_price
FROM staging.flat_sales_1nf f
JOIN categories cat ON cat.org_id = 'demo' AND cat.name = f.product_category;
