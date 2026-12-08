# Step 05: Relational Databases — Notes

**Live `/mcp` URL:** https://learn-mcp-step-05.tayyablaptop019.workers.dev/mcp

## What this server does

Builds on step 04's auth (Better Auth + D1, companies and roles) and adds a real relational database: Neon serverless Postgres, reached with a fresh `pg.Client` per call (`src/db.ts`), never a module-level pool — Hyperdrive, which pools connections at the edge, arrives in step 06.

Its own Neon project (`step-05-relational-databases`, branch `step-05`) holds a deliberately bad flat spreadsheet (`staging.flat_sales`), and this step normalizes it into a proper relational schema, one normal form at a time.

## The flat spreadsheet, and its three anomalies

`db/migrations/0001_staging_flat_sales.sql` loads 241 order lines into `staging.flat_sales`, one row per order line, with every fact about the customer and the product repeated on every line that mentions them — exactly what a client actually hands over, not a toy example. `scripts/demo-anomalies.ts` proves, against the live database, that all three classic flat-table anomalies are real here, not just claimed:

- **Update anomaly.** Ali Traders moved to Islamabad, but only one of their order lines got updated — `SELECT DISTINCT customer_city FROM staging.flat_sales WHERE customer_name = 'Ali Traders'` returns both `Islamabad` and `Lahore`. There is no single place that holds "Ali Traders' city," so the fact drifted.
- **Insert anomaly.** You can't record a new product ("Label Printer") until it's sold on an actual order line — `INSERT INTO staging.flat_sales (product_name, product_category, unit_price) VALUES (...)` is rejected with `null value in column "order_id" ... violates not-null constraint`, because every row's key is an order line, not a product.
- **Delete anomaly.** Sukkur Traders has exactly one order line on record. Deleting it (run inside a transaction, then rolled back) takes their customer row count from 1 to 0 — all knowledge that Sukkur Traders is even a customer disappears, because the flat table has nowhere else to keep a customer's details once their only order line is gone.

## Normalizing it: 1NF, 2NF, 3NF

Each form is its own migration, stating the rule, pointing at the exact columns that break it, and moving the data — nothing is normalized "all at once."

### 1NF — each cell holds one value (`0002_1nf_split_repeating_groups.sql`)

**The rule:** first normal form says a column never holds more than one value. **What breaks it:** five rows in `staging.flat_sales` hold two products in a single `product_name` cell (e.g. `"Widget A, Steel Bracket"`), marked with a placeholder category, `"Mixed"` — a repeating group in one column, not a typo. **The fix:** `staging.flat_sales_1nf` explodes each such row into one row per product, looking up each product's real category and price instead of `"Mixed"`.

Verified against the live database: 241 rows → 246 rows (the five combined rows became ten), zero rows still marked `"Mixed"`, and the exploded rows resolve to the correct category/price (e.g. `ORD-00004` now has separate `Widget A` and `Steel Bracket` lines, each priced and categorized correctly).

### 2NF — every column depends on the WHOLE key (`0003_2nf_extract_products.sql`)

**The rule:** second normal form says every non-key column must depend on the entire key, not just part of it. **What breaks it:** if `staging.flat_sales_1nf` had the natural composite key `(order_id, product_name)`, then `product_category` and `unit_price` depend only on `product_name` — part of that key — never on `order_id` too. That's a partial-key dependency. **The fix:** extract `categories` and `products` into their own tables, each scoped per company (`org_id` in every key, matching every other business table from step 04 on), so a product's category and catalog price are stored exactly once, not once per order line.

Seeded under `org_id = 'demo'` from the 1NF data. Verified: 4 categories, 12 products, each product's price matching the catalog it came from.

### 3NF — no column depends on another non-key column (`0004_3nf_extract_customers_orders.sql`)

**The rule:** third normal form says no non-key column may depend on another non-key column. **What breaks it:** at the 2NF stage, every order line still carries `customer_name`, `customer_email`, `customer_city` and `customer_phone` directly. All four depend on the customer — and the customer is itself just one more fact about the order line, not part of its key. That's a transitive dependency (`order_line → customer → city`, never `order_line → city` directly). **The fix:** extract `customers` (one row per customer), split `orders` (one row per order) from `order_items` (one row per order line), each scoped per company.

This is also where the update anomaly gets resolved for good: normalizing forces a single answer for Ali Traders' city, so the migration picks whichever city appears on that customer's **most recent order** (`ORDER BY order_date DESC`, not insertion order) as the authoritative value. Verified against the live data: Ali Traders' most recent order (`ORD-00034`, dated 2026-11-10) was on file as `Lahore`, and that's the value `customers` now holds — the stale `Islamabad` row (from an earlier order) is correctly discarded. Using *insertion order* instead would have picked the wrong row here, since the anomaly happened to land on the row with the smallest `order_line_id`, not the most recent `order_date` — a good reminder that "latest" means latest in the real world, not latest inserted.

Verified: 11 customers, 81 orders, 246 order_items (matching the 1NF row count exactly — no order lines were lost or duplicated), zero orphaned `order_items` (every `product_id` and `order_id` resolves).

### `order_items.unit_price`: a copy, on purpose

`order_items` keeps its own `unit_price`, even though `products.price` already holds "the" price for that product. This is deliberate, not a leftover duplicate: `unit_price` is the price **at the moment of that sale**, and `products.price` is **today's catalog price**. If a product's catalog price changes next month, every past order line must still show what the customer was actually charged — a historical record must never silently rewrite itself just because today's price list changed. In this seed data the two numbers never actually diverge (nothing here changes a catalog price after the fact), but the design still has to hold up the day someone does change one — that's the point of keeping the copy before it's ever tested by a real price change.

### Constraints

Every new table enforces `NOT NULL` on its columns, `CHECK` constraints where a value must be positive (`products.price > 0`, `order_items.quantity > 0`, `order_items.unit_price > 0`, `order_items.line_no > 0`), and `UNIQUE` constraints that encode a real business rule (`categories`/`products`/`customers` are each unique per company by name/name/email). Every primary key is composite and starts with `org_id` — `(org_id, category_id)`, `(org_id, product_id)`, `(org_id, customer_id)`, `(org_id, order_id)`, `(org_id, order_id, line_no)` — and every foreign key includes `org_id` on both sides, so no row can ever reference another company's row, matching AGENTS.md's multi-tenancy rule.

## Entity-relationship diagram

```mermaid
erDiagram
    CATEGORIES ||--o{ PRODUCTS : "has"
    CUSTOMERS ||--o{ ORDERS : "places"
    ORDERS ||--|{ ORDER_ITEMS : "contains"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold as"

    CATEGORIES {
        text org_id PK
        uuid category_id PK
        text name
    }
    PRODUCTS {
        text org_id PK
        uuid product_id PK
        uuid category_id FK
        text name
        numeric price
    }
    CUSTOMERS {
        text org_id PK
        uuid customer_id PK
        text name
        text email
        text city
        text phone
    }
    ORDERS {
        text org_id PK
        text order_id PK
        uuid customer_id FK
        date order_date
    }
    ORDER_ITEMS {
        text org_id PK
        text order_id PK
        int line_no PK
        uuid product_id FK
        int quantity
        numeric unit_price "copy on purpose"
    }
```

Every box's primary key starts with `org_id`, and every arrow (foreign key) carries `org_id` on both ends — a row in one company can never point at a row in another.

## Seeding a real company

`scripts/seed-company.ts` copies the `'demo'` company's `categories`/`products`/`customers`/`orders`/`order_items` into a real company, so a signed-in account sees sample data instead of an empty database:

```bash
npx tsx --env-file=.dev.vars scripts/seed-company.ts <orgId>
```

Find your own `orgId` once you've signed in at least once (which creates your personal company via Better Auth's `organization` plugin), by querying the auth database:

```bash
npx wrangler d1 execute learn-mcp-step-05-auth --command "select id, name from organization" --remote
```

Run for a real company as part of the deploy/test pass (prompt 7): signed up as `stockroom-demo@example.test` through the server's own OAuth flow (Claude.ai's "Add custom connector" dialog redirects straight to `/consent`, and Better Auth's `organization` plugin creates a personal company on first sign-in), giving org_id `4yeowU6Sl30n7a1P21J5Bt42BiRix7zp`. The local machine couldn't reach Neon directly at the time (see "A local-network hiccup" below), so instead of running `seed-company.ts` from this machine, a temporary `dev_seed_own_company` tool was added to the server itself, called once from Claude.ai to copy the `demo` company's data into the new company's `org_id`, then removed again before the final deploy. `seed-company.ts` is still the real, supported way to do this from your own machine — reach for it first; this workaround only exists because of that one session's local connectivity issue.

## How to run it

```bash
npm install
npm run migrate    # applies db/migrations/*.sql to DATABASE_URL, once each ever
npm run dev         # starts the Worker locally with wrangler dev
```

## The read-only tools

The KV notes toolset from steps 2–4 (`list_notes`/`get_note`/`create_note`/`delete_note`, its `note://{id}` resource and `summarize_notes` prompt) is gone, along with the `NOTES` KV binding — this step's business data lives in Neon now. Three read-only tools replace them, each scoped to the caller's own company (`getCaller().orgId`) and each backed by a fixed query the model can never override with its own SQL:

- **`describe_schema`** — reads the live schema straight from Postgres's own `information_schema` catalog (not a hardcoded description), for the five normalized tables, plus each table's row count for the caller's own company (`src/schema-info.ts`).
- **`answer_business_question`** — a Zod enum of 10 named questions (`monthly_revenue`, `top_products_by_revenue`, `top_products_by_quantity`, `best_customers_by_revenue`, `revenue_by_category`, `average_order_value`, `orders_per_customer`, `recent_orders`, `customers_by_city`, `slow_moving_products`), each a fixed, parameterized SQL string in `src/sales-queries.ts`. The model only ever picks a name; the query text is never built from anything it supplies.
- **`compare_designs`** — a Zod enum of 3 named comparisons (`customer_city_consistency`, `product_category_accuracy`, `revenue_totals`), each running one query against the shared `staging.flat_sales` teaching fixture and the equivalent query against the caller's own normalized tables, side by side, with a written explanation of the anomaly. `revenue_totals` surfaces a real, verified gap: the flat spreadsheet's total ($1,139,800.00) undercounts the normalized tables' total ($1,169,155.00 for the `demo` company) by $29,355, because every "Mixed" row could only record one price for what were actually two separate products.

Tested with 24 Vitest tests across two files (`src/index.test.ts`, `src/cimd-transport.test.ts`), run against the real Neon `step-05` branch, not a mock — each test seeds a fresh, randomly-named company's worth of data and deletes it in `afterAll`/`finally`, so the shared `demo` data is never touched and nothing accumulates (verified: zero non-`demo` rows remain in `customers` after a full test run). Tenant isolation is covered directly: a dedicated test seeds two different companies with different revenue figures and confirms neither company's `answer_business_question` or `describe_schema` result ever includes the other's numbers.

## A real bug found by cross-client testing

Deploying and testing live (prompt 7) surfaced a genuine bug in `describe_schema`'s foreign-key reporting that the test suite's looser assertions (`fk.toTable === "categories"`) hadn't caught. Asked to "explain the sales database schema" in Claude.ai, the model itself flagged the output as garbled: foreign keys were listed as every possible pairing of a composite key's columns, not just the matching ones (e.g. `org_id -> categories.category_id` showing up alongside the correct pairing).

The root cause: Postgres's `information_schema.key_column_usage` and `information_schema.constraint_column_usage` each list their side of a foreign key's columns, but nothing in either view ties the *n*th column on one side to the *n*th column on the other — joining them directly on `constraint_name` alone produces a cross-product for any multi-column (composite) foreign key. Every foreign key in this schema is composite (`org_id` plus the real key column), so every single one was affected.

The fix (`src/schema-info.ts`) reads `pg_constraint.conkey`/`confkey` instead — arrays of attribute numbers in matching positional order — and pairs them up with `unnest(...) WITH ORDINALITY` joined on ordinal position. Verified: `tsc --noEmit` clean, all 24 existing tests still green, and a redeploy plus a repeat of the same Claude.ai prompt showed clean, correctly-paired foreign keys with no follow-up complaint from the model.

This is exactly why the step tests in two real clients instead of stopping at the test suite: a loose assertion had silently accepted cross-product garbage as "a foreign key array that mentions the right table."

## A local-network hiccup (not a code bug)

Partway through testing, `pg.Client` connections from the local dev machine to the Neon `step-05` branch started failing with `ECONNRESET` on connect — across `npm run seed:company`, `npm run migrate`, and a bare-bones test script, all using the same `DATABASE_URL`. The Neon console showed the branch healthy, and the *deployed Worker* reached that same connection string fine the whole time (confirmed via a live `describe_schema` call), so this was a transient condition on the local machine's network, not a problem with the branch, the migrations, or the connection string — and it had cleared up by the time a full `npx vitest run` was run again later (24/24 passed, no changes needed).

## Tested in Claude and ChatGPT

Added as a custom connector in both clients (Server URL `https://learn-mcp-step-05.tayyablaptop019.workers.dev/mcp`, OAuth), signed in as the real test account above, and ran the same three prompts in each:

1. *"Using the learn-mcp-step-05 connector, explain the sales database schema: what tables exist, their columns, keys and how they relate."*
2. *"What were our monthly revenue totals, who are our top 5 customers by revenue, and what are the top 5 products by revenue?"*
3. *"Why did the old spreadsheet show one of our customers with two different cities on file?"*

**Claude.ai** (`claude.png`): correctly described all 5 tables, their composite primary keys and foreign keys; computed monthly revenue, top customers and top products from the real seeded data; and explained the Ali Traders anomaly, correctly resolving the live `customers` table's city to Lahore (matching the migration's "most recent order wins" rule) while noting the flat spreadsheet still showed both Islamabad and Lahore.

**ChatGPT** (`chatgpt.png`): same three prompts, same connector, same results — 5 tables with 354 total rows, clean (non-duplicated) foreign keys after the fix, the same monthly revenue series (best month May 2026 at 142,285, worst April 2026 at 29,680), the same top-5 customers (Faisalabad Textiles first at 187,740) and top-5 products (Filing Cabinet first at 492,000), and the same Ali Traders explanation (two cities on the old flat spreadsheet, `Lahore` as the one normalized value). No differences in substance between the two clients.

One operational lesson worth keeping: after redeploying, an *already-open* Claude.ai chat kept showing a stale tool list even after "Refresh tools list" and a full disconnect/reconnect of the connector — only starting a brand-new chat picked up the change reliably. Confirmed via `wrangler tail` that the server itself always returned the correct, current tool list, so this was Claude.ai's client-side caching, not a server bug.

Try these same three prompts yourself, in either client, once the `learn-mcp-step-05` connector is added and signed in.

## Security fix: a deploy-blocking bug found in step 8, fixed back here

Found while testing step 8 live in Claude and ChatGPT: `auth.ts`'s `const secret = env.BETTER_AUTH_SECRET || crypto.randomUUID()` fails every real deploy with Cloudflare error 10021 ("Disallowed operation called within global scope... generating random values are not allowed within global scope") — `betterAuth({...})` is built once at module scope, so `secret` has to be ready before any request runs, and the Workers runtime's startup validation evaluates that module-scope code without secrets necessarily bound. Setting `BETTER_AUTH_SECRET` does **not** fix it; the random call itself is what's rejected, regardless of configuration.

Fixed by replacing the random fallback with a fixed, named placeholder (`MISSING_BETTER_AUTH_SECRET`, exported from `auth.ts`) — generating no value, so there's nothing for the runtime to object to — and adding a check at the top of `index.ts`'s `fetch` handler that returns a `500` on every request while that placeholder is still in place, rather than ever signing anything with it. This keeps the original intent (a missing secret must fail *safe*, not fail *open*) while moving the decision to request time, where it's safe to branch on it. Re-typechecked and re-ran the full test suite after the fix (one run hit the already-documented real-Postgres connection-contention flakiness on an unrelated test; a clean re-run passed 24/24) — no regressions from this fix. Redeployed; `curl /mcp` returns `401` as expected.

## Practice questions

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C — 10/10, answered without AI before checking the key.

## Reflection

What I learned: how to turn a deliberately bad flat spreadsheet into a properly normalized schema one rule at a time (1NF → 2NF → 3NF), and that `describe_schema`'s correctness has to be checked against a *live* client, not just loose test assertions — my own test suite's `fk.toTable === "categories"` check happily accepted a cross-product bug that a real conversation with Claude caught immediately.

What was hard, and how I got past it: the `information_schema` foreign-key query looked right until Claude itself pointed out the garbled output — tracking down why took reading how `key_column_usage` and `constraint_column_usage` actually join (they don't pair columns positionally at all), and switching to `pg_constraint`'s `conkey`/`confkey` arrays with `unnest(...) WITH ORDINALITY` instead. A separate, unrelated hurdle was a flaky local connection to Neon (`ECONNRESET`) that had nothing to do with my code — I worked around it with a temporary server-side seeding tool rather than losing time chasing a problem that wasn't mine to fix, and it resolved itself.

What I will learn next on my own: more about Hyperdrive and connection pooling (step 6), since a fresh `pg.Client` per request is simple but won't scale, and I want to understand what Hyperdrive actually changes about that before I get there.

## Next up

- Step 06: Hyperdrive, paginated/transactional tools, and row-level security.
