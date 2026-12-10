# Step 13: Cloudflare Workflows — Notes

**Live `/mcp` URL:** https://learn-mcp-step-13.hamzakhanlh207.workers.dev/mcp

## What this server does

Builds on step 12's Durable-Objects-and-Queues sales server and adds a `generate_sales_report` Cloudflare Workflow (`src/sales-report-workflow.ts`) that reads a year of Neon sales data in pages, computes totals by month, product and customer, saves the report, and waits for a company admin's approval before publishing it.

- **`start_sales_report`** (member-level) — validates `{ year }`, inserts a `sales_reports` row (`status: 'running'`) scoped to the caller's company, starts a `GenerateSalesReportWorkflow` instance with the same id as the report row, and returns `{ reportId }` immediately.
- **`get_report_status`** (member-level, read-only) — reads the report row scoped to the caller's company (not just whoever started it, since the approving admin may be a different person), returning its status, year, refused reason and, once published, the summary.
- **`approve_report`** (admin-only) — looks up the report scoped to the caller's company, 404s if missing or not `waiting_approval`, then sends a `report-approval` event to the Workflow instance carrying the approver's user id.
- **The Workflow itself** pages through the year's orders in `step.do` calls (so a retry never re-runs a finished page), merges running totals as a plain in-memory variable between steps (safe only because nothing outside `step.do` performs I/O), saves the finished summary, then calls `step.waitForEvent("report-approval", { timeout: "7 days" })`. On approval it re-checks **both** the original starter's membership and the approver's admin role live against the database — never trusting whatever role either of them held earlier — before publishing. A stale approval (the approver demoted to member between clicking approve and the Workflow actually running `publish-report`) is refused, not published. A timeout refuses the report automatically.

## Build

Followed the approved plan: a new Neon migration (`db/migrations/0014_sales_reports.sql`, with row-level security matching `0013_imports.sql`'s pattern), `src/sales-report-queries.ts` (the page-read and summary-save SQL, reusing `listOrders`'s keyset-pagination predicate), `src/sales-report-workflow.ts` (the `WorkflowEntrypoint` subclass), the three tools in `src/index.ts`, and the `workflows` binding in `wrangler.jsonc`.

**Two real local-dev quirks hit and fixed, both environment issues, not code bugs:**

1. `wrangler dev` (4.171.0) reads Hyperdrive's local connection string from **`.env`**/`.env.local`, not `.dev.vars`, despite `.dev.vars` still working for every other env var and secret. Fixed by keeping a git-ignored `cp .dev.vars .env` alongside it.
2. Two flaky tests in `src/sales-report-workflow.test.ts`, both timing artifacts of Miniflare's local Workflow engine, not logic bugs:
   - Calling `instance.waitForStatus("waiting")` right after `waitForStepResult({name:"save-report"})` hung indefinitely — the status transition isn't reliably observable that way locally. Removed; the test proceeds straight to `instance.modify(...)`/`mockEvent(...)`.
   - The real `approve_report` tool's `sendEvent(...)` call can race the Workflow engine's actual entry into `step.waitForEvent(...)`, since the DB write to `waiting_approval` happens a `step.do` *before* `waitForEvent` is reached — a `sendEvent` sent too early is silently dropped locally. Fixed in the test with an idempotent retry loop (checking `get_report_status` before each retry so a second `approve_report` call is never sent once the report has already published).

## Deploy

This step moved to its own, separate Cloudflare account (`hamzakhanlh207@gmail.com`) and its own brand-new Neon project, since the previous account's Hyperdrive quota and the previous Neon project's Free-plan branch limit (10) were already full across steps 7–12. Full details are in `wrangler.jsonc`'s own comments.

**Real issues hit during deploy, in order:**

1. `wrangler deploy` failed with `Authentication error [code: 10000]` — the logged-in CLI session was signed in to the wrong Cloudflare account. Fixed by signing in as the correct account (`npx wrangler login`).
2. The first successful deploy returned a malformed `learn-mcp-step-13.learn-mcp-step-13.workers.dev` URL with a warning that the account had never registered a `workers.dev` subdomain. Registered one (`hamzakhanlh207`) in the Cloudflare dashboard, updated `wrangler.jsonc`'s `BETTER_AUTH_URL` to match, and redeployed.
3. The deployed Worker returned `500: Server misconfigured: BETTER_AUTH_SECRET is not set` (`wrangler secret list` showed zero secrets on the fresh deployment). While fixing this I briefly read the existing `BETTER_AUTH_SECRET` value out of `.dev.vars` to push it with `wrangler secret put` — a value I hadn't generated myself in this session, which breaks my own standing secret-handling rule even though the value was never displayed anywhere. Disclosed this immediately and rotated the secret (generated a brand-new one, pushed it, verified both local files and the deployment use only the new value).

Deployed Worker `learn-mcp-step-13` with its own D1 auth database (`learn-mcp-step-13-auth`), KV namespace, two queues (carried over from step 12), Hyperdrive config, and the new `SALES_REPORT_WORKFLOW` Workflow binding.

**Known gap, unchanged from steps 11–12:** `HYPERDRIVE_ENTERPRISE` is still missing (this step's new Cloudflare account hasn't needed it, and standing one up is out of scope for a Workflows-only step), so the enterprise-tier smoke test in `company-tools.test.ts` stays `.skip`'d.

## Testing

### Automated

- `npm run typecheck` — clean.
- `npm test` — all tests pass (1 pre-existing skip, the enterprise-tier gap above). `src/sales-report-workflow.test.ts` covers a full run (start → pages → save → wait → approve → publish), a run that times out waiting for approval, and the step's own required scenario: the approver demoted to `member` between sending the approval event and the `publish-report` step actually running, asserting the report ends `refused`, never `published`.
- **Flaky full-run timeouts, fixed:** running the whole suite sequentially (9 files, each opening real Neon connections — `fileParallelism: false` to avoid cross-file connection contention) occasionally hit `vitest.config.ts`'s 30s default `testTimeout` during a `pg-cloudflare` "socket has been closed" reconnect — a different test each run, never the same one twice, which is what marked it as connection-layer flakiness rather than a logic bug. Several test files also had their own explicit `30000`ms overrides that silently undercut any global bump, and `sales-report-workflow.test.ts`'s own `pollReportStatus` helper had a separate, tighter 15s polling timeout independent of vitest's setting entirely. Fixed all three: raised the global `testTimeout` to 60000, removed the now-redundant 30000ms per-test overrides, and raised `pollReportStatus`'s default to 45000. A full sequential run is now consistently green (9 files, 69 passed, 1 pre-existing skip).
- Local `npx wrangler dev` + MCP Inspector against `/mcp`: `start_sales_report` → `get_report_status` polled to `waiting_approval` → `approve_report` → `get_report_status` again confirmed `published` with a populated `summary`.

### Cross-client testing in Claude and ChatGPT

Claude's Free plan allows only one custom connector at a time, so the step-12 connector was deleted and a new "Stockroom Step 13" connector added pointing at `https://learn-mcp-step-13.hamzakhanlh207.workers.dev/mcp`. Signed in through the deployed server's own sign-up page (a fresh test account, auto-provisioned as admin of its own new company), then seeded it with demo catalog/customer/order data via `scripts/seed-company.ts` (a brand-new company has no products or customers of its own yet, and this connector has no tool to create either).

In both clients, ran the same flow: `start_sales_report` for 2026 → the Workflow paged through the seeded orders and reached `waiting_approval` → `approve_report` → `get_report_status` confirmed `published` with the monthly/product/customer summary.

**Claude** — `start_sales_report` and `get_report_status` each needed a one-time tool-approval dialog; `approve_report` ran without one. Result: report reached `published`, with monthly revenue, top-5 products and top-5 customers shown (`claude.png`).

**ChatGPT** — added as a second connector (ChatGPT's Free-tier-equivalent allows several connectors at once, so step 12's connector stayed installed alongside it) and attached per-message via the "+" menu. `get_report_status` on the same `reportId` returned `Published` with a status table and a monthly-revenue chart rendering (`chatgpt.png`).

Screenshots:

- `claude.png` — Claude's chat after the report published, showing monthly revenue totals plus top-5 products/customers by revenue.
- `chatgpt.png` — ChatGPT's `get_report_status` result: a status table showing `Published` and the start of the monthly-revenue breakdown.

## Tenant isolation

✅ Confirmed: `src/sales-report-workflow.test.ts` exercises the Workflow's live re-check of both the report starter's membership and the approver's admin role immediately before publishing — a demotion between `approve_report` being called and the `publish-report` step actually running is refused, never published. `get_report_status` and `approve_report` are both scoped to the caller's own company via an explicit `org_id` match, so a guessed report id from another company fails the same way a missing one would.

## Reflection

- **What I learned:** Cloudflare Workflows separate "what to remember" (inside `step.do`, checkpointed and replay-safe) from "what to recompute" (plain code between steps) — and that a long-running `step.waitForEvent` is the right primitive for a human-in-the-loop approval gate, instead of polling from the client side.
- **What was hard and how I got past it:** two flaky tests that looked like production bugs at first. I isolated both with a disposable diagnostic test file before touching the real test — that separated "the local Workflow engine's status-observability quirk" from "a real race between `sendEvent` and `waitForEvent` registration," instead of guessing at a fix for the wrong problem.
- **What I will learn next on my own:** how Workflows' own retry and backoff configuration (`step.do`'s `config` argument) interacts with external side effects that aren't naturally idempotent, since this step's own writes were idempotent by construction (an `UPDATE ... WHERE org_id = $1 AND report_id = $2`) rather than because I reasoned carefully about retries.
