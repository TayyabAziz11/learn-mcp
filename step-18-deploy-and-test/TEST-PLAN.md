# Cross-client test plan

Run this against **staging** before every production release, then run the
short **smoke** section (at the end) against production after it. Record
each run in the table at the bottom, and copy the pass counts into
`evals/manual-passes.json` (that file is what the CI release gate reads).

Staging: `https://learn-mcp-step-18-staging.hamzakhanlh207.workers.dev/mcp`
Production: `https://learn-mcp-step-18.hamzakhanlh207.workers.dev/mcp`

Clients: **claude.ai**, **Claude Desktop** and **ChatGPT** (custom MCP
server, in ChatGPT Plugins). The same server behaves differently in each,
so each gets its own run. Use a test company, never a customer's.

## A. Connect (once per client, per environment)

| # | Check | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| A1 | Add the server's `/mcp` URL as a custom connector | | | |
| A2 | The sign-in page opens and a test user can sign in | | | |
| A3 | After sign-in the tool list appears (29 tools) | | | |
| A4 | A second test user in another company signs in and sees only their own data | | | |

## B. Tool choice: all 30 prompts

Send each prompt in `evals/prompts.json` (exact wording, in order, in one
long chat) and mark **PASS** if the model chose the expected tool with the
expected arguments. The file lists the tool and widget each prompt expects,
and its notes explain known overlaps. These cover all 29 tools:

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

## C. Widgets (each must render, not just return text)

| # | Prompt (prompt number) | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| C1 | Orders from last month (5) | Orders table widget, scrolls, theme matches the host | | | |
| C2 | Revenue chart by customer (6) | Sales chart widget with data | | | |
| C3 | Place an order (7) | Order form widget pre-filled; submitting it works | | | |
| C4 | 2024-2026 report, watch it (27) | Task status widget updates its progress | | | |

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
2. List tools (29 should appear).
3. Call `describe_schema` and `list_orders` (read-only) and confirm real
   results and the table widget.
4. Check the logs for those two calls.

If any step fails, roll back (see RELEASE.md) before investigating.

## Run log

| Date | Commit | Environment | claude.ai | Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-16 | 9a7ee94 | staging | 30/30 | not run | 30/30 | claude.ai 26/30 in order; 14, 21, 25, 26 passed on re-run after fixing test data (evals/results.md) |
| 2026-12-16 | 1494413 | production smoke | pass | not run | not run | CI deploy (Worker version 8177809b). No token → 401 with resource metadata; OAuth sign-in via CIMD; `describe_schema` and `list_orders` ok (new company, 0 orders); both in Workers Logs as `result: ok`, only the known Postgres socket-close noise (screenshot claude-production-smoke.png) |
