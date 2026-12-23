-- Stockroom Inventory's business tables, normalized to 3NF (NOTES.md,
-- "Neon tables"):
--   suppliers            one row per supplier
--   products             one row per product, with its reorder rule
--   stock_movements      every change to stock, append-only
--   stock_on_hand        a view: the sum of a product's movements
--   purchase_orders      one row per order, with its status
--   purchase_order_lines one row per product on an order
--
-- Nothing derived is stored: stock on hand is summed from the movements and
-- an order's total from its lines, so neither can drift from its source.
-- Every table carries org_id, every key starts with it (so a foreign key can
-- never point into another company), and every table forces row-level
-- security on app.tenant_id.

CREATE TABLE suppliers (
  org_id         TEXT NOT NULL,
  supplier_id    UUID NOT NULL DEFAULT gen_random_uuid(),
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email          TEXT CHECK (email IS NULL OR email ~ '^[^@\s]+@[^@\s]+$'),
  phone          TEXT CHECK (phone IS NULL OR length(phone) <= 40),
  lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 365),
  payment_terms  TEXT CHECK (payment_terms IS NULL OR length(payment_terms) <= 200),
  -- Free text from people: never treated as instructions (src/text-safety.ts).
  notes          TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id)
);
CREATE UNIQUE INDEX suppliers_org_name_idx ON suppliers (org_id, lower(name));

CREATE TABLE products (
  org_id                TEXT NOT NULL,
  product_id            UUID NOT NULL DEFAULT gen_random_uuid(),
  sku                   TEXT NOT NULL CHECK (sku ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$'),
  name                  TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  unit                  TEXT NOT NULL DEFAULT 'each' CHECK (length(unit) BETWEEN 1 AND 20),
  unit_cost             NUMERIC(12, 2) NOT NULL CHECK (unit_cost >= 0),
  -- Reorder when on hand falls to this, ordering reorder_quantity.
  reorder_point         INTEGER NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_quantity      INTEGER NOT NULL DEFAULT 1 CHECK (reorder_quantity > 0),
  preferred_supplier_id UUID,
  active                BOOLEAN NOT NULL DEFAULT true,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, preferred_supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE stock_movements (
  org_id          TEXT NOT NULL,
  movement_id     BIGINT GENERATED ALWAYS AS IDENTITY,
  product_id      UUID NOT NULL,
  -- Signed: receipts add, sales take away; a count is stored as the
  -- difference it made, so the sum is always the stock on hand.
  quantity        INTEGER NOT NULL CHECK (quantity <> 0),
  kind            TEXT NOT NULL CHECK (kind IN ('receipt', 'sale', 'adjustment', 'count')),
  -- A purchase order number, an invoice, "weekly count"...
  reference       TEXT CHECK (reference IS NULL OR length(reference) <= 80),
  note            TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_by      TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A retried call with the same key records the movement once.
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  PRIMARY KEY (org_id, movement_id),
  UNIQUE (org_id, idempotency_key),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  CHECK (kind <> 'receipt' OR quantity > 0),
  CHECK (kind <> 'sale' OR quantity < 0)
);
CREATE INDEX stock_movements_product_idx ON stock_movements (org_id, product_id, created_at DESC);

-- security_invoker: a view otherwise runs with its owner's rights, and the
-- owner isn't held to row-level security, so a plain view would show every
-- company's stock to anyone who can read it.
CREATE VIEW stock_on_hand WITH (security_invoker = true) AS
  SELECT p.org_id, p.product_id, COALESCE(SUM(m.quantity), 0)::INTEGER AS on_hand
  FROM products p
  LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.product_id
  GROUP BY p.org_id, p.product_id;

CREATE TABLE purchase_orders (
  org_id               TEXT NOT NULL,
  po_id                UUID NOT NULL DEFAULT gen_random_uuid(),
  -- Shown to people as PO-<number>; unique within the company.
  po_number            INTEGER NOT NULL CHECK (po_number > 0),
  supplier_id          UUID NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('pending_approval', 'approved', 'sent', 'received', 'rejected', 'cancelled')),
  created_by           TEXT NOT NULL,
  decided_by           TEXT,
  decision_note        TEXT CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  notes                TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
  -- The draft this order came from: submitting the same draft twice makes
  -- one order (build prompt 6).
  draft_id             UUID,
  workflow_instance_id TEXT,
  reminders_sent       INTEGER NOT NULL DEFAULT 0 CHECK (reminders_sent >= 0),
  last_reminder_at     TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at           TIMESTAMPTZ,
  sent_at              TIMESTAMPTZ,
  received_at          TIMESTAMPTZ,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_number),
  UNIQUE (org_id, draft_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE INDEX purchase_orders_status_idx ON purchase_orders (org_id, status, created_at DESC);

CREATE TABLE purchase_order_lines (
  org_id     TEXT NOT NULL,
  po_id      UUID NOT NULL,
  line_no    INTEGER NOT NULL CHECK (line_no > 0),
  product_id UUID NOT NULL,
  quantity   INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The cost agreed for this order, which may differ from the product's
  -- current unit_cost later: a fact about the order, not the product.
  unit_cost  NUMERIC(12, 2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'stock_movements', 'purchase_orders', 'purchase_order_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
    EXECUTE format('REVOKE TRUNCATE ON %I FROM app_user', t);
  END LOOP;
END
$$;

-- Movements are the history of the stock: a mistake is corrected with a new
-- adjustment, never by rewriting or deleting the old row.
REVOKE UPDATE, DELETE ON stock_movements FROM app_user;
-- Orders are cancelled or rejected, never deleted.
REVOKE DELETE ON purchase_orders, purchase_order_lines FROM app_user;
