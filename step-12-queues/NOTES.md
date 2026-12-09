# Step 12: Queues — Notes

**Live `/mcp` URL:** https://learn-mcp-step-12.tayyablaptop019.workers.dev/mcp

## What this server does

Builds on step 11's Durable-Objects sales server and adds background bulk order imports via Cloudflare Queues (`src/import.ts`, the `queue()` handler in `src/index.ts`).

- **`bulk_import_orders`** (admin-only) — parses and validates a CSV of historical orders (`customer_name,customer_email,customer_city,customer_phone,product_name,quantity,unit_price,order_date`, capped at `MAX_IMPORT_ROWS`), records an `imports` row, and enqueues one message per batch onto `learn-mcp-step-12-order-imports` carrying the tenant envelope (`orgId`, `userId`, `requestId`) and the CSV rows — never a company or user column in the CSV itself.
- **`get_import_status`** (member-level, read-only) — reads back `imports`/`import_rows` for the caller's own company: total rows, rows completed, rows failed, per-row failure reasons, and whether the import has finished.
- **The queue consumer** re-resolves the caller's current membership and role from D1 immediately before each batch (not from whatever `bulk_import_orders` saw at enqueue time), refusing the whole import if the user is no longer a member or no longer an admin. Per-row business errors (bad email, unknown product) are recorded and acknowledged, never retried; only infrastructure errors (a dropped Neon connection) trigger `message.retry()`. A dead-letter consumer (`learn-mcp-step-12-order-imports-dlq`) finishes an import that ran out of retries so it always reaches `done` instead of hanging in `processing` forever.
- **Idempotent writes:** `orderId = imp:${importId}:${rowNumber}` plus an `(org_id, import_id, row_number)` upsert on `import_rows` make an at-least-once redelivery a no-op rather than a duplicate write or double count.

See `TENANCY.md`'s "Step 12: tenancy for background work (Queues)" section for the full write-up of these decisions.

## Deploy

Deployed Worker `learn-mcp-step-12` with its own D1 auth database (`learn-mcp-step-12-auth`), KV namespace, Neon branch (`step-12`, forked from `step-11`), Hyperdrive config for the shared tier, and the new queue + dead-letter queue.

**Two real issues found and fixed after deploy, not before:**

1. Migration `db/migrations/0013_imports.sql` existed in the repo but had never actually been run against the step-12 Neon branch (`npm run migrate` had last been run before that file was written) — every test referencing the `imports`/`import_rows` tables failed with `relation "imports" does not exist` until `npm run migrate` was re-run.
2. The deployed Worker threw `BetterAuthError: Database schema mismatch` (Cloudflare error 1101) on every request — `learn-mcp-step-12-auth`'s Better Auth migration had never been applied to the *remote* D1 database. Fixed with `npx wrangler d1 migrations apply learn-mcp-step-12-auth --remote` (38 commands), confirmed with a direct `SELECT name FROM sqlite_master` query, then a second `wrangler deploy` to clear a stale isolate that had cached the old "missing tables" check.

Only `BETTER_AUTH_SECRET` was strictly required as a production secret — Google sign-in degrades gracefully when its two env vars are unset, and `DATABASE_URL` is a local-dev-only fallback (production reads `env.HYPERDRIVE.connectionString`).

**Known gap, unchanged from step 11:** `HYPERDRIVE_ENTERPRISE` is still missing (the Cloudflare account is at its free-plan limit of 10 Hyperdrive configs), so the enterprise-tier smoke test in `company-tools.test.ts` stays `.skip`'d. Shared-tier companies, which is everything tested here, are unaffected.

## Testing

### Automated

- `npm run typecheck` — clean.
- `npm test` — 8 test files, 63 passed, 1 skipped (the pre-existing enterprise-tier gap above).
- `src/import.test.ts` (11 tests) covers: CSV parsing/validation, row limits, admin-only enforcement, idempotent redelivery (a redelivered batch writes exactly once), a demotion mid-import being refused by the queue consumer's live membership re-check, and the dead-letter consumer finishing a batch that ran out of retries.

Two test-harness bugs were found and fixed while writing `import.test.ts`, not production bugs: a race between the handler's own promise and reading `getQueueResult`, and a misunderstanding of `QueueResult.ackAll` (it only reflects the batch-level `ackAll()` shortcut, not per-message `message.ack()` calls — fixed by asserting on `explicitAcks`/`retryMessages` instead).

### Cross-client testing in Claude and ChatGPT

Signed up a fresh test account (`stockroom-step12-test@karachifoods.test`) directly through the deployed server's own sign-up page, then seeded it with demo catalog data via `scripts/seed-company.ts` (found its `orgId` by querying `learn-mcp-step-12-auth` directly, since a brand-new company has no products of its own to reference in a CSV).

Claude's free plan allows only one custom connector at a time, so the step-11 connector was removed first and a new "Stockroom Step 12" connector added in its place pointing at `https://learn-mcp-step-12.tayyablaptop019.workers.dev/mcp` (its URL is noted here in case step 11 needs to be re-added: `https://learn-mcp-step-11.tayyablaptop019.workers.dev/mcp`).

In both clients, ran the same test: `bulk_import_orders` with a 3-row CSV — one valid row (an existing product, no price/date so the catalog price and today's date are used), one row with an invalid email, and one row naming a product not in the catalog — then `get_import_status` once the import finished.

**Claude** — `bulk_import_orders` needed a one-time tool-approval dialog (`claude.png`); `get_import_status` ran without approval since it's read-only. Result: 1 of 3 rows imported, 2 failed, with the correct per-row reasons (`invalid customer_email "not-an-email"`; `no such product in your catalog, "Magic Carpet"`).

**ChatGPT** — same CSV shape, different row values. ChatGPT's own permission dialog named exactly what data it was about to share (contact details, names, cities) before running the tool. Result: identical shape — 1/3 rows processed, 2 failed, matching failure reasons, shown as a progress bar with a row-by-row table (`chatgpt.png`).

Screenshots:

- `claude.png` — Claude's chat after `get_import_status` returned the finished import: "The import finished: 3 of 3 rows were processed, 1 succeeded and 2 failed," with the row-by-row table and both failure reasons.
- `chatgpt.png` — ChatGPT's final "Import completed" card: a 1/3 progress bar and the same row-by-row breakdown with failure reasons.

## Tenant isolation

✅ Confirmed: `src/import.test.ts`'s suite exercises a demoted admin's redelivered batch being refused by the queue consumer's live D1 membership check (not the role captured at enqueue time), and a valid admin's redelivered batch still writing exactly once — both independent of each other. See `TENANCY.md` for the full decision record.

## Reflection

**What I learned:** background work breaks the assumption that "the caller is still allowed to do this" holds for the lifetime of an action — a queue message can sit for seconds or be retried for minutes after the user who started it was demoted or removed. The fix isn't carrying the role forward more carefully, it's re-reading authority from the source of truth right before every consequential write, exactly as if it were a fresh request. I also learned that `QueueResult.ackAll` is a much narrower signal than its name suggests: it only tells you the handler called the batch-level shortcut, not that every message actually succeeded — `explicitAcks`/`retryMessages` are the fields that answer that question.

**What was hard, and how I got past it:** the three queue-consumer tests failing with no thrown exception was confusing at first, because the handler was visibly doing the right thing (I could see rows written correctly in the database) while the assertion still failed. I got past it by temporarily logging the whole `QueueResult` object instead of guessing at which field was wrong, which showed `explicitAcks` correctly populated and `retryMessages` empty — proof the handler worked and the test's assertion was checking the wrong thing. The second hard part was the production "schema mismatch" error persisting even after I'd confirmed via direct D1 query that the migration had applied — I didn't think to suspect isolate-level caching until `wrangler tail` kept showing the identical stale error on every request regardless of what I changed in the database.

**What I'll learn next on my own:** I want to dig into how Cloudflare Queues' retry/backoff timing actually behaves under real failure conditions (not just the test harness's instant redelivery), and what a sensible `max_retries`/dead-letter policy looks like for a write that's expensive to redo versus one that's cheap.
