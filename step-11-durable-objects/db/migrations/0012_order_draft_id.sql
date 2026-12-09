-- Step 11: submit_draft (src/index.ts) must be safe to retry. A draft order
-- is built over several tool calls in a UserState Durable Object
-- (src/user-state.ts), then written to Neon as a real order and only then
-- cleared from the object. If the write succeeds but the client never sees
-- the response (a dropped connection, a timeout) and retries, the retry
-- must land on the *same* order, not a second one (book lesson 19.6 / this
-- step's practice question 6).
--
-- draft_id carries the Durable Object's own draftId (crypto.randomUUID(),
-- generated once per draft) onto the order it produces. A partial unique
-- index — not a table-wide UNIQUE, since most orders are placed directly
-- through create_order with no draft behind them at all, and NULL never
-- violates uniqueness in Postgres — lets createOrder (src/orders.ts)
-- detect "this draft already became an order" and return the existing
-- order instead of inserting a second one.
ALTER TABLE orders ADD COLUMN draft_id UUID;

CREATE UNIQUE INDEX orders_org_draft_id_key ON orders (org_id, draft_id) WHERE draft_id IS NOT NULL;
