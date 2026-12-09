-- Third normal form: no non-key column depends on another non-key column.
-- At the 2NF stage, every order line still carries customer_name,
-- customer_email, customer_city and customer_phone directly. All four
-- depend on the customer — and the customer is itself just one more fact
-- about the order line, not part of its key. That's a transitive
-- dependency (order_line -> customer -> city, never order_line -> city
-- directly) — the 3NF violation this migration fixes.
--
-- It splits the order lines into customers (one row per customer),
-- orders (one row per order) and order_items (one row per order line),
-- each scoped per company with the company in every key.
CREATE TABLE customers (
  org_id      TEXT NOT NULL,
  customer_id UUID NOT NULL DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL,
  email       TEXT NOT NULL,
  city        TEXT NOT NULL,
  phone       TEXT NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE orders (
  org_id      TEXT NOT NULL,
  order_id    TEXT NOT NULL,
  customer_id UUID NOT NULL,
  order_date  DATE NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

-- unit_price is kept here on purpose, even though products.price already
-- holds a price: this is the price at the moment of THIS sale. A later
-- catalog price change (products.price) must never silently rewrite a
-- historical order line's total — see NOTES.md for why.
CREATE TABLE order_items (
  org_id     TEXT NOT NULL,
  order_id   TEXT NOT NULL,
  line_no    INTEGER NOT NULL CHECK (line_no > 0),
  product_id UUID NOT NULL,
  quantity   INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- One customer row per email. The flat data has two different cities on
-- record for Ali Traders (an update anomaly planted in 0001) — normalizing
-- forces a single answer, so this keeps whichever city appears on that
-- customer's most recent order (by order_date), not whichever row happened
-- to be inserted last.
INSERT INTO customers (org_id, name, email, city, phone)
SELECT DISTINCT ON (customer_email)
  'demo', customer_name, customer_email, customer_city, customer_phone
FROM staging.flat_sales_1nf
ORDER BY customer_email, order_date DESC, order_line_id DESC;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT DISTINCT ON (f.order_id)
  'demo', f.order_id, cu.customer_id, f.order_date
FROM staging.flat_sales_1nf f
JOIN customers cu ON cu.org_id = 'demo' AND cu.email = f.customer_email
ORDER BY f.order_id, f.order_line_id;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT
  'demo', f.order_id,
  row_number() OVER (PARTITION BY f.order_id ORDER BY f.order_line_id) AS line_no,
  p.product_id, f.quantity, f.unit_price
FROM staging.flat_sales_1nf f
JOIN products p ON p.org_id = 'demo' AND p.name = f.product_name;
