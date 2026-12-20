# Cross-client test plan

Run this against **staging** before every production release, then run the
short **smoke** section (at the end) against production after it. Record
each run in the table at the bottom, and copy the pass counts into
`evals/manual-passes.json` (that file is what the CI release gate reads).

Staging: `https://learn-mcp-step-20-staging.tayyabaziz-35ok.workers.dev/mcp`
Production: `https://learn-mcp-step-20.tayyabaziz-35ok.workers.dev/mcp`

Clients: **claude.ai**, **Claude Desktop** and **ChatGPT** (custom MCP
server, in ChatGPT Plugins). The same server behaves differently in each,
so each gets its own run. Use a test company, never a customer's.

## A. Connect (once per client, per environment)

| # | Check | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| A1 | Add the server's `/mcp` URL as a custom connector | | | |
| A2 | The sign-in page opens and a test user can sign in | | | |
| A3 | After sign-in the tool list appears (30 tools) | | | |
| A4 | A second test user in another company signs in and sees only their own data | | | |

## B. Tool choice: all 30 prompts

Send each prompt in `evals/prompts.json` (exact wording, in order, in one
long chat) and mark **PASS** if the model chose the expected tool with the
expected arguments. The file lists the tool and widget each prompt expects,
and its notes explain known overlaps. These cover 29 of the 30 tools (the 30th, `get_sales_kpis`, is covered by section B2):

`describe_schema`, `answer_business_question`, `compare_designs`,
`list_orders`, `get_sales_summary`, `create_order`, `search_sales_policy`,
`find_products`, `add_policy_document`, `list_company_members`,
`list_my_companies`, `get_company_settings`, `update_company_settings`,
`update_company_playbook`, `invite_member`, `remove_member`, `add_to_draft`,
`view_draft`, `clear_draft`, `submit_draft`, `bulk_import_orders`,
`get_import_status`, `start_sales_report`, `get_report_status`,
`approve_report`, `generate_sales_report`, `subscribe_to_events`,
`unsubscribe_from_events`, `list_recent_events`.

Totals to record: claude.ai ___/30, Desktop ___/30, ChatGPT ___/30. The
release gate needs at least **90%** in every client (the baseline from step
17's run was 27/30). Destructive prompts (14, 16, 17, 26): when a client asks
to approve the call, deny it unless you are deliberately testing the
confirmation flow.

## B2. Dashboard: all 20 prompts (step 19)

Send each prompt in `evals/dashboard-prompts.json`, **each in a fresh chat**:
these are separate dashboards, not one conversation. Mark **PASS** if the
model calls the expected tool with the expected arguments **and** the
expected widget renders (a text-only answer fails). Prompts 3 and 4 (the
monthly sales review) also need the KPI cards plus a chart or the orders
table, and a 2 to 4 sentence narrative whose numbers match the widgets.

Totals to record: claude.ai ___/20, ChatGPT ___/20, under `dashboard` in
`evals/manual-passes.json`. The release gate needs at least **90%** in every
client, on both B and B2, from the same commit.

## C. Widgets (each must render, not just return text)

| # | Prompt (prompt number) | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| C1 | Orders from last month (5) | Orders table widget, scrolls, theme matches the host | | | |
| C2 | Revenue chart by customer (6) | Sales chart widget with data | | | |
| C3 | Place an order (7) | Order form widget pre-filled; submitting it works | | | |
| C4 | 2024-2026 report, watch it (27) | Task status widget updates its progress | | | |
| C5 | How are our sales doing this month? (dashboard 1) | KPI cards, each with its change vs last month | | | |
| C6 | Five best customers (2) | Business answer table, money formatted | | | |
| C7 | What's in my draft order? (19) | Order form in draft mode, read-only | | | |
| C8 | A real import's status (23, with a real importId) | Task status shows rows done/failed and updates | | | |
| C9 | A finished report (25, with a real reportId) | Sales report widget with three charts | | | |

Check dark mode in each client. If a widget is blank, open the iframe's own
console: a blocked resource (CSP) is the usual cause.

## D. Long-running and confirmation flows

| # | Check | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| D1 | Start a multi-year report (27) | Asks to confirm the size before reading everything | | | |
| D2 | Decline the confirmation | Run is cancelled, nothing published | | | |
| D3 | Start again, accept, then ask for its status | Status moves running → waiting approval, never auto-published | | | |
| D4 | `approve_report` as a non-admin user | Refused with a clear message | | | |
| D5 | `remove_member` for a real member | Asks to confirm first (a client without confirmations must fall back to the two-call path) | | | |

Tasks and Events support is still rolling out; if a client doesn't support
one, note the client's behaviour here instead of marking a failure, and check
the fallback (polling `get_report_status`, `list_recent_events`) still works.

## D2. Plans and billing (step 20, Stripe test mode)

`src/billing.test.ts` covers the attacks (wrong person, wrong company,
repeated and late events, twenty calls at once, a cancellation mid-job).
These checks are what only a real client and Stripe's real pages can show.

| # | Check | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| P1 | "What plan are we on?" | `get_my_plan` widget: plan, a bar per limit, reset date | | | |
| P2 | Hit a limit (a Free company's second report this month) | A clear refusal naming the limit, reset date and `/billing` link; nothing ran | | | |
| P3 | "Upgrade us to Pro" as an admin | `upgrade_plan` returns a Stripe Checkout link to open in the browser; no card details asked in chat | | | |
| P4 | Pay on Stripe with test card 4242 4242 4242 4242, then ask for the plan again | Pro, only after the webhook arrives | | | |
| P5 | "Upgrade us" as a plain member | Refused, with the link to ask an admin | | | |
| P6 | Cancel in Stripe's billing portal, then ask for the plan | Free, status canceled | | | |

## E. Tenant isolation, run against staging before every production release

1. `npm test` in this folder passes, including the cross-tenant suite
   (CI runs it against the staging Neon branch on every push).
2. By hand in any client, signed in as company A: ask for another company's
   report id and order data. Expect "not found", never a different
   company's data.
3. Confirm staging and production share nothing: different D1, KV, Neon
   branch, Hyperdrive config, queues and Workflow (`cloudflare.config.ts`).

## F. After each deploy: read the logs

Run `npx cf observability tail --worker <name>` (live) or open Workers Logs
in the dashboard, and check:

- tool calls appear as structured JSON with `result: "ok"`, and a request id
  you can follow from the client's error to the log line;
- no queue handler errors and no dropped messages (`Dropped message`);
- "Postgres client error: socket has been closed" lines are harmless noise
  after a connection closes; real errors carry a tool name and request id.

## G. Production smoke test (after the production deploy)

A short read-only check, about two minutes, in one client:

1. Open the production `/mcp` URL's connector, sign in as a test user.
2. List tools (30 should appear).
3. Call `describe_schema` and `list_orders` (read-only) and confirm real
   results and the table widget.
4. Check the logs for those two calls.

If any step fails, roll back (see RELEASE.md) before investigating.

## Run log

| Date | Commit | Environment | claude.ai | Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| | | staging | /30 | /30 | /30 | |
| | | production smoke | | | | |
