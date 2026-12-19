-- Step 8: search by meaning. Adds pgvector, policy documents/passages, and
-- product descriptions — all under the same forced row-level security as
-- every other business table, inside the same Neon database (book lesson
-- 19.13). The embedding model is bge-m3 on Workers AI, which returns 1,024
-- numbers per vector (field guide F4) — the vector(1024) column widths
-- below must match it exactly, or every insert fails.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per uploaded/loaded document version. add_policy_document
-- replaces a document's passages in one transaction when a new version of
-- the same document_id is loaded (see src/policy-documents.ts), so this
-- table exists mainly to give every passage a stable document_id to join
-- against and to record when each version was loaded.
CREATE TABLE IF NOT EXISTS policy_documents (
  org_id      TEXT NOT NULL,
  document_id TEXT NOT NULL, -- e.g. "discounts.md" — short, human-readable
  loaded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per passage (book lesson 19.13: one passage per rule, not per
-- whole document, so a citation points at exactly the rule that answered
-- the question). embedding is nullable only for the instant between an
-- insert and its embed() call completing; every tool that reads this table
-- filters embedding IS NOT NULL.
CREATE TABLE IF NOT EXISTS policy_passages (
  org_id      TEXT NOT NULL,
  passage_id  UUID NOT NULL DEFAULT gen_random_uuid(),
  document_id TEXT NOT NULL,
  line        INTEGER NOT NULL, -- the rule's line number in its source document, for citations
  content     TEXT NOT NULL,
  embedding   vector(1024),
  PRIMARY KEY (org_id, passage_id),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Product descriptions, searched by meaning (find_products). Nullable:
-- only the sample products below (and any a company adds later) have one;
-- a product with no description simply can't be found by find_products,
-- same as a passage with no embedding yet.
ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_passages TO app_user;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM app_user;

-- One plain sentence per sample product, written here rather than
-- generated, so the search's expected matches (evals/retrieval.json) are
-- predictable. Added for the 'demo' company only — scripts/seed-company.ts
-- copies these into each real company, and npm run embed fills in
-- description_embedding for each company's own copy of the row (RLS means
-- one company's embedding is never visible to another's find_products
-- call, even though the text is the same).
UPDATE products SET description = CASE name
  WHEN 'Widget A' THEN 'A general-purpose steel hardware widget used to join or support other parts.'
  WHEN 'Widget B' THEN 'A smaller, lighter steel widget for light-duty assembly work.'
  WHEN 'Steel Bracket' THEN 'An L-shaped steel bracket for mounting shelves or supporting a load against a wall.'
  WHEN 'Copper Wire 10m' THEN 'A 10 meter spool of copper wire for electrical wiring and repairs.'
  WHEN 'LED Panel' THEN 'A flat LED ceiling panel light for bright, energy-efficient indoor lighting.'
  WHEN 'Extension Cord' THEN 'A power extension cord for reaching an outlet that is out of range.'
  WHEN 'Office Chair' THEN 'An adjustable office chair with armrests for all-day desk work.'
  WHEN 'Desk Lamp' THEN 'A small desk lamp for focused reading or work light at a desk.'
  WHEN 'Filing Cabinet' THEN 'A lockable metal filing cabinet for storing paper documents.'
  WHEN 'Printer Paper (ream)' THEN 'A ream of standard white printer and copier paper.'
  WHEN 'Ballpoint Pens (box)' THEN 'A box of blue ballpoint pens for everyday office writing.'
  WHEN 'Sticky Notes (pack)' THEN 'A pack of small sticky notes for short reminders and labels.'
  ELSE description
END
WHERE org_id = 'demo';

-- A sample product the existing categories don't cover, so find_products
-- has something to find by meaning rather than by name — e.g. a search for
-- "something for keeping vaccines cold" should surface this product even
-- though "cold storage" and "vaccine" appear nowhere in its name.
INSERT INTO categories (org_id, category_id, name)
SELECT 'demo', gen_random_uuid(), 'Appliances'
WHERE NOT EXISTS (SELECT 1 FROM categories WHERE org_id = 'demo' AND name = 'Appliances');

INSERT INTO products (org_id, product_id, category_id, name, price, description)
SELECT
  'demo',
  gen_random_uuid(),
  (SELECT category_id FROM categories WHERE org_id = 'demo' AND name = 'Appliances'),
  'Portable Mini-Fridge',
  5400.00,
  'A compact, portable mini-fridge that holds a steady cold temperature, suitable for storing vaccines or other temperature-sensitive supplies.'
WHERE NOT EXISTS (SELECT 1 FROM products WHERE org_id = 'demo' AND name = 'Portable Mini-Fridge');
