# Step 06: Production Data Tools on Neon — Notes

**Live `/mcp` URL:** https://learn-mcp-step-06.tayyablaptop019.workers.dev/mcp

## What this server does

Builds on step 05's relational sales database and makes it production-ready: every tool now reaches Postgres through Hyperdrive, connecting as a least-privilege role instead of the branch owner, every business-table query runs inside a `forTenant` transaction that sets this request's tenant for row-level security to enforce, and two new read tools plus one write tool (`list_orders`, `get_sales_summary`, `create_order`) round out the sales toolset beyond the fixed `answer_business_question` set.

## Neon branches and Hyperdrive

This step's Neon project (`learn-mcp-step-05` project, since branches share one project — see step 05's notes) now holds three branches: `step-05` (unchanged), `step-06` (forked from `step-05`, the "production" branch this server's Hyperdrive config and deployed secrets point at), and `step-06-dev` (forked from `step-06`, for local work and as a stand-in for a dev environment; local `wrangler dev` itself is blocked here by this machine's outbound port-5432 restriction — see "Known local-testing limitation" below).

Hyperdrive config `learn-mcp-step-06-sales` (`afeee0f59f6b43058334f1be93ac8a38`) points at the `step-06` branch, connecting as `app_user` (not the branch owner), with query caching **disabled**. This matters specifically because of row-level security: Hyperdrive's query cache keys on the query text alone, not on the per-transaction `app.tenant_id` value a request sets — with caching on, an identical query string from two different companies could return one company's cached rows to the other (book lesson 19.9). `wrangler.jsonc`'s `hyperdrive` binding is the only way `src/db.ts` reaches Postgres now; `DATABASE_URL` in `.dev.vars` is kept only for `scripts/migrate.ts` and `scripts/seed-company.ts`, which run on this machine with owner privileges and can't go through Hyperdrive.

### Current state: this step's Hyperdrive config was retired (2026-12-09)

After this step was tagged, the Cloudflare account reached
the free plan's limit of 10 Hyperdrive configs. To make room for step 12, I
deleted `learn-mcp-step-06-sales` (`afeee0f5…`), as recorded in
`step-12-queues/wrangler.jsonc`. So today:

- The Worker is still deployed: `/mcp` answers `401` with its OAuth
  metadata, and sign-in works (D1 is untouched).
- The tools that read the sales database fail, because the Hyperdrive
  binding points at a config that no longer exists.
- The Neon `step-06` branch, its data and its migrations are unchanged; only
  the connection config is gone.

To bring it back (about 15 minutes, on the first Cloudflare account):

1. Free one Hyperdrive slot, for example by retiring a config of an older,
   already-graded step and noting it there, or use the paid plan.
2. In my own terminal, recreate the config against the `step-06` branch as
   `app_user`, with caching off:
   `npx wrangler hyperdrive create learn-mcp-step-06-sales --connection-string="<app_user connection string>" --caching-disabled`
   (the password goes only into that terminal, never into chat or a file).
3. Put the new ID in `wrangler.jsonc` (`hyperdrive[0].id`) and redeploy with
   `npm run deploy`.
4. Call `list_orders` from Claude to confirm.

## The least-privilege `app_user` role (`db/migrations/0005_app_user_role.sql`)

Created with plain SQL (`CREATE ROLE ... NOBYPASSRLS`), never through the Neon console or API — both of those create a role that inherits membership in `neon_superuser`, which carries `BYPASSRLS` and would make every row-level security policy added later a no-op for that role. `app_user` gets `SELECT, INSERT, UPDATE, DELETE` on every business table and the sequences behind their UUID defaults, `SELECT` on the shared `staging` schema (needed by `compare_designs`), and explicitly **no `TRUNCATE`** — `TRUNCATE` ignores row-level security entirely, so a role that could run it could always wipe another tenant's rows no matter what policies exist.

Verified directly (both by a live SQL query against the Neon branch and by `src/tenant-isolation.test.ts`'s "database-level facts" tests):
- `SELECT rolbypassrls FROM pg_roles WHERE rolname = 'app_user'` → `f` (false).
- `SELECT * FROM information_schema.role_table_grants WHERE grantee = 'app_user' AND privilege_type = 'TRUNCATE'` → no rows.

## Row-level security (`db/migrations/0006_row_level_security.sql`)

Every business table (`categories`, `products`, `customers`, `orders`, `order_items`) gets `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and one policy: `USING`/`WITH CHECK (org_id = current_setting('app.tenant_id', true))`. `FORCE` matters because migrations run as the table owner (`neondb_owner`) — `ENABLE` alone exempts the owner from its own policies, which would make this protection meaningless for any role that is, or is a member of, the owner. Because `FORCE` applies to the owner too, **even this step's own test fixtures and migration/seed scripts must set `app.tenant_id` before touching a business table** — `src/index.test.ts`'s `seedSalesData`/`cleanupSalesData` and `src/tenant-isolation.test.ts`'s equivalents all go through `forTenant`, exactly like a real tool handler, for this reason.

`src/db.ts`'s `forTenant(connectionString, orgId, fn)` is the one path every tool now uses to touch a business table: it opens a connection, runs `BEGIN`, sets `app.tenant_id` with `set_config(..., true)` (transaction-scoped, so a connection Hyperdrive reuses for a different tenant's later request never inherits a stale value), runs `fn`, and commits or rolls back.

### Lesson 19.10 gaps closed

- **Identical "not found" errors.** `create_order`'s validation (`src/orders.ts`) throws the same `OrderValidationError` message ("No such customer: ...", "No such product: ...") whether the id belongs to another company (filtered out by RLS) or doesn't exist at all — a caller can never tell those two cases apart.
- **No `SECURITY DEFINER` functions or non-`security_invoker` views reachable by `app_user`.** This schema defines none; confirmed by inspection (no `CREATE FUNCTION` or `CREATE VIEW` anywhere in `db/migrations/`).
- **No `TRUNCATE` for `app_user`.** Covered above.
- **No row data in logs.** `db.ts`'s connection-error listener and `orders.ts`'s validation errors only ever log/report ids and fixed messages, never row contents.

## Live cross-tenant verification (Neon SQL Editor)

Because this machine can't run `npm test` against Neon directly (see below), I validated the three new tools' underlying query logic by hand against the live `step-06` branch: seeded two synthetic companies (`e2e-co-a`, `e2e-co-b`) with their own category/product/customer/order/order_item rows, switching `app.tenant_id` with `set_config(..., false)` between statements, then ran representative versions of `list_orders`'s filter, `get_sales_summary`'s per-product aggregate, and `create_order`'s inserts, all scoped to `e2e-co-a`:

- Filtering `e2e-co-a`'s orders by `e2e-co-b`'s product id → **0 rows** (no cross-tenant leak via a filter parameter).
- `get_sales_summary`-style per-product revenue for `e2e-co-a` → **1 row**, Product A only; Bob's 2,331 revenue never appeared.
- A legitimate order insert for `e2e-co-a` referencing its own customer/product → succeeded, row confirmed present.
- An order insert for `e2e-co-a` referencing `e2e-co-b`'s customer id → **rejected**, with `ERROR: insert or update on table "orders" violates foreign key constraint "orders_org_id_customer_id..."` — the composite foreign key (`org_id`, `customer_id`) on `orders` catches a cross-tenant reference on its own, before RLS's `WITH CHECK` even has to; this is an extra layer of defense this schema already had from step 5's normalization, not something added in this step.

All seeded rows for both companies were deleted afterward (same `set_config` pattern, one `DELETE` per table per org). This confirms the tools' query logic is correct against a real database; it does not replace running `src/tenant-isolation.test.ts` and `src/index.test.ts` themselves, which additionally check the MCP tool layer (auth, Zod validation, error shapes) and should still be run on an unrestricted machine or in CI (see "Known local-testing limitation" below).

## Live client testing in Claude and ChatGPT (claude.jpg, chatgpt.jpg)

Beyond the Neon SQL Editor verification above and the automated tests (which this machine can't run locally — see the limitation below), I connected the deployed server to both claude.ai and ChatGPT as custom connectors, completed each one's own OAuth flow (claude.ai auto-detected the server's CIMD client; ChatGPT's "Add custom MCP server" dialog reached the same `/consent` page once its own OAuth redirect completed), and drove a real `list_orders` → `create_order` exchange in each client against the live `step-06` database. This caught three real bugs that none of the earlier checks (typecheck, the data-matrix test, or the manual SQL verification) could have caught, because none of them exercise the live MCP protocol the way an actual client consumes it:

1. **`orderDate` came back as a JS `Date` object, not a string.** `pg` (node-postgres) parses a Postgres `date` column into a native `Date` at runtime by default. Both `sales-queries.ts`'s `OrderSummaryRow` interface and `index.ts`'s Zod `outputSchema` declared `orderDate: string`, which was simply wrong about what `pg` actually returns — TypeScript and Zod, as written, didn't catch this, because the interface itself asserted the wrong runtime shape; it only surfaced as a real tool-call validation failure in a live Claude session. **Fixed** by changing the SQL to `to_char(o.order_date, 'YYYY-MM-DD') AS order_date` in both `sales-queries.ts` and `orders.ts`, so the database guarantees a string rather than relying on `pg`'s client-side type coercion.
2. **No tool exposed `customerId`/`productId` at all.** `create_order` requires UUID-format ids, but every existing read tool returned only human-readable names. A model working from natural conversation alone had no legitimate way to get an id to pass — and, correctly, refused to guess one. **Fixed** by adding `customerId` and a `products: {productId, name}[]` array to `list_orders`'s query, row type, and output schema.
3. **The IDs were in `structuredContent` but never appeared in the tool's `content` text, and the live client only reads the text.** Even after fix #2, retrying in the same claude.ai session still showed no ids — the model's own diagnosis was "the IDs went into the tool's structured result but not its text output; the text output is the part I actually receive." This is a live, concrete instance of the coding convention "return structured content alongside a short text summary": the text summary itself must carry every field a model might need to act on next, because `structuredContent` cannot be assumed to reach the model's reasoning in every client. **Fixed** by rewriting `list_orders`'s text output to interpolate `[customerId: ...]` and `[productId: ...]` directly into each human-readable line, not just into `structuredContent`.

After each fix: `npm run typecheck`, `wrangler deploy`, then retried the same conversation in claude.ai until `list_orders` → `create_order` succeeded end to end (order `c1a88964-ccb6-456c-9ca0-c338fb2ee6e7`, Rs. 13,000.00, saved as `claude.jpg` — the browser tool's cached screenshot was a true JPEG despite an initial `.png` name, so it's named by its real format). The same exchange was then repeated in ChatGPT with no further code changes needed (order `90f27cc2-fdd5-47a3-8236-1ebbfcbd6617`, Rs. 1,100.00, saved as `chatgpt.jpg`), confirming the three fixes weren't claude.ai-specific workarounds.

**A finding worth flagging, not yet acted on:** while seeding test data for this, I ran `SELECT org_id, count(*) FROM categories WHERE org_id = 'demo'` in the Neon Console's SQL Editor with no `app.tenant_id` set, and it still returned rows, despite `categories` having `FORCE ROW LEVEL SECURITY`. This strongly suggests the Console's own connecting role carries `BYPASSRLS` (very likely via membership in `neon_superuser`) — exactly the reason this step's migration creates `app_user` by hand instead of through the console or API. It also explains why `scripts/seed-company.ts` (a raw `openDbClient` call with no tenant context) can run its `INSERT ... SELECT ... FROM ... WHERE org_id = 'demo'` statements successfully: `FORCE` does not apply to a `BYPASSRLS` role under Postgres semantics, console or otherwise. None of this is a bug in this step's own RLS policies — `app_user` itself still has `rolbypassrls = false`, as verified above — but it's worth remembering that **the Neon Console SQL Editor is not a safe place to test that RLS is being enforced**; only a connection authenticating as `app_user` (as every tool does, via Hyperdrive) proves that.

## The data matrix: three planted bugs, and which check catches each

`src/tenant-isolation.test.ts` is this step's data-matrix test (book lesson 19.12): two companies, every new tool, tried against the other company's data. Below is what each of three representative bugs would do, and which check in this repo would catch it — written as documentation rather than as a live plant/revert cycle on the test suite itself (that still needs an unrestricted machine or CI, per the limitation below), though the live SQL verification above exercises the same query logic the data matrix targets.

1. **A policy written as `WITH CHECK (true)` instead of checking `org_id`.** If `0006_row_level_security.sql`'s `tenant_isolation` policy on, say, `orders` were `WITH CHECK (true)`, Alice's `create_order` call could write a row into `orders` that `USING`-side reads from Bob's session would then also see (since `USING` would be unaffected, but any policy edited to `WITH CHECK (true)` on the same table signals the same mistake was made to its `USING` clause in a real plant). **Caught by:** the data-matrix test's cross-tenant assertions in `tenant-isolation.test.ts` — Bob's revenue (2331) or order id would start appearing in Alice's `list_orders`/`get_sales_summary` results, failing those `expect` calls immediately.
2. **A tool calling `openDbClient` directly instead of `forTenant`.** Skips setting `app.tenant_id` entirely, so RLS's `current_setting('app.tenant_id', true)` compares each row's `org_id` against an empty string — matching no company's rows. **Caught by:** the same data-matrix test, but differently — instead of a leak, the *caller's own* data silently disappears (e.g. `describe_schema`'s row counts drop to 0, or `list_orders` returns nothing for a company that definitely has orders), which the existing assertions in `index.test.ts` and `tenant-isolation.test.ts` that check a company's own data **is** present would fail against.
3. **A query missing `org_id` from its own `WHERE` clause, with RLS still enabled.** E.g. `SELECT * FROM products` with no `WHERE org_id = $1` at all. **The data matrix cannot catch this one** — RLS still filters the result down to the caller's own rows, so the tool still behaves correctly from the outside, and every data-matrix assertion still passes. The bug is real (the query does needless work that would leak every company's products the instant RLS were ever disabled or `app_user` ever gained `BYPASSRLS`), but nothing observable changes. **Caught by:** `tenant-isolation.test.ts`'s last `describe` block, a static, source-level check that reads `src/sales-queries.ts`'s own text and asserts every query template and hand-built `WHERE` clause names `org_id = $1` explicitly — independent of any live database connection or RLS state.

This is why the step keeps both kinds of check: the data matrix is the right test for "does this behave correctly," and the static query-level check is the right test for "does this query also defend itself, not just rely on the database underneath it."

## Known local-testing limitation (corrected)

The earlier diagnosis in this section said outbound port 5432 was blocked on this machine. That was wrong — re-tested while building step 7 (whose tests opened real port-5432 connections to Neon repeatedly, successfully) and confirmed again here: port 5432 is not blocked. `npm test` now actually runs against real Neon branches and the results below are genuine, not a port-443-only SQL Editor stand-in.

Running it surfaced two real, fixed issues, plus one confirmed environment limitation:
- `src/tenant-isolation.test.ts`'s "query-level org_id check" test used `fs.readFile(path.join(import.meta.dirname, ...))` to read `sales-queries.ts` at test time — unsupported by the Workers test runtime's filesystem shim (`TypeError: File path must be a file: URL`). **Fixed** by importing the file as raw text instead (`import salesQueriesSrc from "./sales-queries.ts?raw"`), the same fix already used in step 7's copy of this file.
- The suite's own seed/cleanup helpers (`seedSalesData` in `index.test.ts`, `seedCompany`/`cleanupCompany` in `tenant-isolation.test.ts`) write through `env.DATABASE_URL`, which `.dev.vars` points at the `step-06-dev` Neon branch, while every tool call reads through `env.HYPERDRIVE`, which this environment's local override had pointed at a *different* branch (the `step-06` production branch) — two genuinely separate Neon databases, so a row seeded on one was invisible to a query against the other (`expected +0 to be 1`). Not a server bug: the server is correct, this was a local test-run configuration mismatch. **Fixed** by pointing the local `HYPERDRIVE` override at the same branch `DATABASE_URL` already uses.
- `vitest.config.ts` now sets `fileParallelism: false`, and the data-matrix test's timeout is 60s, not 30s: every test file opens real Postgres connections, and the Workers test runtime's socket shim (`pg-cloudflare`) adds real latency and occasionally drops one (`This socket has been closed`) that plain Node's `pg` to the identical host never does (confirmed directly: 8/8 rapid connections from plain Node succeeded while the same connection string intermittently failed inside the test runtime) — the same, already-documented environment limitation as step 7's `TENANCY.md`, not a logic bug.

With all three addressed, `npm test` passes **28/28** (confirmed twice, including the previously-timing-out data-matrix test re-run alone). `npm run typecheck` is clean.

## Security fix: a deploy-blocking bug found in step 8, fixed back here

Found while testing step 8 live in Claude and ChatGPT: `auth.ts`'s `const secret = env.BETTER_AUTH_SECRET || crypto.randomUUID()` fails every real deploy with Cloudflare error 10021 ("Disallowed operation called within global scope... generating random values are not allowed within global scope") — `betterAuth({...})` is built once at module scope, so `secret` has to be ready before any request runs, and the Workers runtime's startup validation evaluates that module-scope code without secrets necessarily bound. Setting `BETTER_AUTH_SECRET` does **not** fix it; the random call itself is what's rejected, regardless of configuration.

Fixed by replacing the random fallback with a fixed, named placeholder (`MISSING_BETTER_AUTH_SECRET`, exported from `auth.ts`) — generating no value, so there's nothing for the runtime to object to — and adding a check at the top of `index.ts`'s `fetch` handler that returns a `500` on every request while that placeholder is still in place, rather than ever signing anything with it. This keeps the original intent (a missing secret must fail *safe*, not fail *open*) while moving the decision to request time, where it's safe to branch on it. Re-typechecked and re-ran the full test suite after the fix — **28/28 passing**, no regressions. Redeployed; `curl /mcp` returns `401` as expected.

## Practice questions

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B — **10/10**, answered without AI and without the code open, scored against the book's answer key afterward.

## Reflection

What I learned: row-level security isn't one switch — `ENABLE` alone still lets the table owner through, so without `FORCE` every migration and seed script I write would quietly bypass the exact protection I was trying to add. I also learned that a cache and a security boundary don't mix by default: Hyperdrive's cache doesn't know about `app.tenant_id`, so turning caching off wasn't a performance afterthought, it was part of the security design.

What was hard, and how I got past it: this machine blocks outbound port 5432, so I couldn't run `npm test` or `wrangler dev` against Neon locally at all. Rather than guessing that the RLS policies and the new tools worked, I went around the block — the Neon console's SQL Editor talks to Postgres over HTTPS, so I used it to seed two fake companies and run the exact query logic behind `list_orders`, `get_sales_summary`, and `create_order` by hand, confirming neither company could see or write the other's rows, and that a cross-tenant insert failed outright (caught by a foreign-key constraint before RLS's own check even had to fire). It's not a substitute for the automated test suite, but it's real evidence rather than a guess, and I was honest about that difference in `NOTES.md` instead of claiming the tests passed when I couldn't run them.

What I will learn next on my own: step 7 builds on this with proper multi-tenancy (dedicated databases for enterprise tenants, and a single tenant-resolution module instead of handling `org_id` per tool), so I want to understand the isolation-model trade-offs — shared tables with RLS vs. dedicated databases — well enough to explain to a client why one company might need the latter and most don't.

## Migrations applied

| File | What it does | Applied to |
| --- | --- | --- |
| `0001`–`0004` | Staging data and 1NF/2NF/3NF normalization (step 05) | `step-05`, `step-06`, `step-06-dev` |
| `0005_app_user_role.sql` | Creates the least-privilege `app_user` role with grants, no `TRUNCATE` | `step-06`, `step-06-dev` |
| `0006_row_level_security.sql` | Enables and forces RLS with a `tenant_isolation` policy on every business table | `step-06`, `step-06-dev` |

Applied via the Neon console's SQL Editor (not `scripts/migrate.ts`) because of the local port-5432 block noted above; `schema_migrations` was updated by hand in the same SQL session so a future `npm run migrate` from an unrestricted machine sees them as already applied and doesn't try to re-run them.
