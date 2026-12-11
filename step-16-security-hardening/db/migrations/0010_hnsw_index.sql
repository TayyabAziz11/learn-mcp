-- Step 8 build prompt 8: an ANN index for the two vector columns.
--
-- EXPLAIN on this step's own data (a handful of passages/products per
-- company) shows a plain Seq Scan: a sequential scan computing the exact
-- distance to every row and sorting is both exact and, at this size,
-- faster than any index could be (book lesson 19.14 — a small table scans
-- quickly and exactly; an index trades exactness for speed at scale, and
-- it only pays for itself once the table is big enough that "every row"
-- stops being cheap). Postgres' planner already knows this: pgvector lets
-- it choose a Seq Scan over an index scan whenever the index would be
-- slower, so creating the index below changes nothing about the EXPLAIN
-- output you see today, and nothing about exactness today.
--
-- HNSW is an *approximate* nearest-neighbor index: once a company has
-- enough rows that a full scan actually costs something (rule of thumb:
-- tens of thousands of passages or product rows for one org_id — these
-- tables are per-company via RLS, so what matters is one company's row
-- count, not the table's total across every company), the planner starts
-- using the index instead, trading a small chance of missing the true
-- nearest neighbor for much faster search. `m` and `ef_construction` are
-- pgvector's defaults; a cite-or-abstain tool like search_sales_policy
-- cares more about not hallucinating a citation than about finding the
-- single closest passage, so the default recall is an acceptable trade
-- here without first measuring a real regression in
-- evals/retrieval.json's found-in-top-3 number.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON products USING hnsw (description_embedding vector_cosine_ops);
