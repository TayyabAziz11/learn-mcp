# Step 20 notes

Live `/mcp` URL: https://learn-mcp-step-20.tayyabaziz-35ok.workers.dev/mcp
Route: FDE Hackathon (working through the bootcamp on my own for the past two weeks, learning each step properly as I build it)
Hours: in class 0 · at home 15 · total 15   (all build sessions on my own, no classes)

## Setup

Copied from step 19 (`step-19-done`) by following "Copying a step" in
AGENTS.md: every tracked source and config file, without step 19's
README, notes or screenshots. Worker, queue and Workflow names now start
with `learn-mcp-step-20`, and `evals/manual-passes.json` starts empty, so
step 20 needs its own staging eval pass before production.

Step 20 runs on a **second free Cloudflare account**. The first account
already had 9 of the free plan's 10 D1 databases (steps 13 to 19), and
step 20 needs two more (staging and production). A second account keeps
every earlier step live while it is graded, without deleting anything or
paying for Workers Paid (docs/costs-and-cleanup.md, "The D1 database
limit"). Step 20's CI deploys with its own `STEP_20_CLOUDFLARE_API_TOKEN`
and `STEP_20_CLOUDFLARE_ACCOUNT_ID` secrets for that account.

Neon:

- Staging is the branch `step-20-staging`, copied from `step-19-staging` in
  the `learn-mcp-step-13` project, with auto-delete off.
- Production is a separate Neon project, `learn-mcp-step-20` (branch
  `production`), because the first project had reached the Free plan's
  10 branches. It started empty, with all 17 migrations applied, so it has
  the demo data but none of step 19's production rows.
- Both step 20 databases gave `app_user` a new random password, because
  `db/migrations/0005_app_user_role.sql` has the original one in plain text
  and is committed. Branches for steps 6 to 19 still use that committed
  password.
- Each database is reached through its own Hyperdrive config, with caching
  off.

`compatibilityDate` stays at 2026-12-15: the pinned workerd refuses newer
dates, which stops `npm test` and `cf dev`.

Local check on 2026-12-19: typecheck clean, architecture check passed,
tests 119 passed and 1 skipped (17 files, against `step-20-staging`).

The first staging deploy was made by hand with `--secrets-file` (fresh
staging-only secrets, file deleted afterwards), because Cloudflare won't
create a new Worker without its required secrets. CI deploys staging from
then on.

## Plan design (build prompt 2)

From book lessons 17.9 and 20.15: the plan check runs on the server on
every call, widget calls take the same path, a failed check is a tool error
with the one link that fixes it, and payment happens on Stripe's page, with
the server told only by a webhook.

### Plans

| | Free | Pro | Team |
| --- | --- | --- | --- |
| Price | $0 | $29 a month | $99 a month |
| Tool calls a month | 300 | 5,000 | 25,000 |
| AI searches a month (`find_products`, `search_sales_policy`, `add_policy_document`) | 30 | 1,000 | 5,000 |
| Sales reports a month | 1 | 20 | 100 |
| Import rows a month | 200 | 10,000 | 100,000 |
| Members | 2 | 5 | 25 |

Why these numbers (estimates, to check against the pricing pages): the
fixed cost is Workers Paid ($5 a month per account) plus Neon (about $5 to
$20 a month at this size). A plain tool call costs a fraction of a cent;
embeddings, year-long reports and bulk imports cost the most, so they get
their own, smaller meters. Free costs almost nothing to serve, and one Pro
company covers its share of the fixed costs several times over after
Stripe's fee (about 2.9% + 30¢).

The month is a calendar month in UTC. A call counts when it starts, even if
it then fails. `get_my_plan` and `upgrade_plan` never count, so a company at
its limit can still see why and fix it.

### Where things live

- Neon: `plans` (the catalogue), `company_plans` (each company's plan and
  Stripe IDs, under row-level security), `checkout_sessions` (session ID
  to company, recorded when the server creates the session) and
  `stripe_events` (event IDs already processed).
- A `CompanyUsage` Durable Object named `org:<orgId>` counts the month's
  usage and keeps a copy of the plan. It handles one request at a time, so
  many calls at once can't go past a limit.
- The webhook has no signed-in user, so it finds the company through two
  narrow `SECURITY DEFINER` lookups (by session ID or subscription ID) and
  then changes the plan through `forTenant` as a service identity.

### The check on every call

One gate in `fetch()`, before the MCP handler, charges each `tools/call`
against the company's plan. A new tool is covered without extra code, and
a call from a widget goes through the same gate. At the limit, the tool
doesn't run: the server returns a tool error saying which limit, when it
resets and the `/billing` link for an admin. The per-user rate limit stays
as it is.

### Payment outside the chat

- `/billing`: a signed-in page listing your companies, plans and usage, with
  Upgrade buttons for admins. The server creates the Stripe Checkout
  session for that company and redirects to Stripe.
- `upgrade_plan` (admin only) returns a Checkout URL to open in the browser.
  The stateless server can't push an elicitation (see step 16's
  `src/confirmations.ts`), so the URL in the result is the URL-mode step, and
  `/billing` is the fallback.
- `get_my_plan` and a `plan-usage` widget show plan and usage. The widget's
  button only opens `/billing`.
- A call that would use 20% or more of a monthly limit asks first, with
  step 16's sealed confirmation.
- The `/stripe/webhook` route verifies Stripe's signature, processes each
  event once, ignores events older than the last change applied, and never
  trusts metadata.

Queued imports, report runs and event deliveries re-check the company's
plan at run time and stop if it was canceled in the meantime.

## Stripe (build prompt 3)

- Test mode only. `npm run stripe:setup` created the Stockroom Pro ($29)
  and Team ($99) monthly prices (found by lookup key, so no price ID is in
  the code) and the staging webhook endpoint for
  `checkout.session.completed`, `customer.subscription.updated` and
  `customer.subscription.deleted`. The script refuses a live key.
- `db/migrations/0018_billing.sql`: plans, `company_plans`,
  `checkout_sessions` and `stripe_events`, with row-level security on the
  company tables. The webhook finds a company through `stripe_routes`,
  which `app_user` can only reach through two `SECURITY DEFINER` functions:
  one records a route for the current tenant, the other returns the
  company for one Stripe ID. So the lookup doesn't depend on the owner role
  bypassing row-level security.
- Checkout (`/billing`, signed in with the browser session): only an admin
  of the company, checked live in D1. The server creates the company's own
  Stripe customer, creates the session, and records the session against
  the company before the browser goes to Stripe.
- Webhook (`/stripe/webhook`): checks Stripe's signature, finds the company
  only from the recorded session or customer (a session recorded for one
  company can't change another's plan, whatever its metadata says), takes
  the plan from the recorded session rather than the event, stores each
  event ID once, ignores events older than the last change applied, and
  writes an audit row as `service:stripe-webhook`.
- Port 5432 to Neon was blocked from this machine while building this, so
  CI now runs `npm run migrate` before the tests.

## The check on every call (build prompt 4)

- `CompanyUsage` (`src/company-usage.ts`) is one Durable Object per company,
  named `org:<orgId>`. It counts tool calls, AI searches, reports and
  imported rows for the calendar month (UTC), and keeps a copy of the plan
  that is never more than 10 minutes old. Neon stays the source of truth.
- The gate (`src/billing/usage.ts`) runs in `fetch()` before the MCP
  handler, so every `tools/call` is charged, a widget's included. At a limit,
  the tool doesn't run and nothing is charged. The client gets a normal tool
  result with `isError`, which says what ran out, when it resets and the
  `/billing` link. `get_my_plan` and `upgrade_plan` are free, so a company at
  its limit can still see why and fix it.
- Reports and imported rows are charged when the work starts. If the work
  uses 20% or more of a monthly limit (on Free, a single report), the tool
  first asks the user to type CONFIRM, with step 16's sealed two-call
  confirmation. The stateless handler can't send `input_required` or an
  elicitation, so the sealed confirmation is the working path for both.
- `upgrade_plan` returns a Stripe Checkout URL to open in the browser.
  Companies that already pay get the billing portal instead, so no second
  subscription is created. The plan changes only from the webhook, which
  then copies it into `CompanyUsage`, and answers 500 if that copy fails,
  so Stripe retries.
- `invite_member` refuses an invitation past the plan's member limit,
  counting pending invitations.
- Run-time checks: an import batch, and a report about to publish, stop with
  a recorded reason if the company canceled its plan after the work started.
- The tests' companies start on Team (`setTestPlan` in
  `src/test-auth-helpers.ts`). Their tests are about reports and imports,
  not billing; prompt 5's billing tests set the plan they need.

## Billing tests (build prompt 5)

`src/billing.test.ts`, 12 tests, all passing. Webhook events are signed
the way Stripe signs them, with the test signing secret, so they go through
the real signature check, and nothing calls Stripe.

- **Wrong person:** a plain member's `upgrade_plan` is refused, no
  Checkout session is recorded and the plan stays Free.
- **Wrong company:** a session recorded for company A, sent with
  metadata naming company B, upgrades A and leaves B alone. A session for A
  paired with B's customer changes neither. A session this server never
  created changes nothing. A forged signature gets 400.
- **Repeated and late events:** the same event twice is applied once,
  with one audit row. An older `customer.subscription.updated` (Pro)
  arriving after a newer one (Team) leaves the company on Team.
- **Plan copy:** after a webhook, the company's `CompanyUsage` object holds
  the new plan, so the next call is checked against it.
- **Races:** with 10 calls left on Free, 20 calls at once let exactly 10
  through and refuse 10, and the counter stops at the limit.
  `get_my_plan` still works at the limit and costs nothing.
- **Large cost:** on Free, a report asks for CONFIRM first and charges
  nothing until confirmed. The confirmed call uses the month's one report,
  so the next report is refused.
- **Cancellation:** an import batch queued before the company canceled is
  refused at the consumer's check, and a report waiting for approval is
  refused at the publish step, each with "canceled its plan" recorded.

## Directory submissions (build prompt 6)

`DISTRIBUTION.md` holds both directories' checklists (marked done, done with
a caveat, or missing), the listing copy, privacy policy and terms drafts,
the reviewer account plan with 5 positive and 3 negative test cases, the
screenshot plan, and what's still missing. Nothing was submitted.

Changed to meet the checklists:
- Three tool annotations, under OpenAI's rule that an overwrite is
  destructive and a user-chosen destination is open-world:
  `update_company_settings` and `update_company_playbook` are now
  destructive, and `subscribe_to_events` is destructive and open-world.
- Widgets have a transparent page background and a `color-scheme` meta
  tag (Claude's checklist).

The ChatGPT listing setting is planned, not built (DISTRIBUTION.md,
section 6). OpenAI's section 5.1 forbids showing plans, promoting upgrades
or linking to checkout, so a `chatgpt-directory` profile, chosen from the
token's OAuth client, keeps every limit but drops `upgrade_plan`, the
`/billing` link and the widget's button.

## Eval pass: why the dashboard prompts name Stockroom

The first step 20 run on staging (`c6d10e2`, 2026-12-20) gave claude.ai
28/30 on the regression set, run in one chat. The dashboard set runs each
prompt in a fresh chat, and there claude.ai (Sonnet 5.5) behaved
differently from step 19's run. When the prompt named no connector, it
searched the connector registry and asked which source to use, instead of
calling a tool. Prompts 1, 3 and 5 stopped there. Nothing in step 20's
server changes this: it's how the client picks a connector. So every
dashboard prompt now starts with "In Stockroom," (each prompt's notes say
so), and both sets were run again, in both clients, on the commit that
made that change.

The two regression fails in that first run came from the order of the
prompts, not the tools. Prompt 21 ("place the draft") follows prompt 20,
which had just discarded the draft. Prompt 26 (approve `2222…`) follows
prompt 25, which had shown `2222…` isn't a valid UUID.

### Known limitation: a multi-year report can't be confirmed from a chat

Found in the ChatGPT run of `4637a7b`, dashboard prompt 20 ("make a sales
report covering 2025 and 2026"). `generate_sales_report` started the run,
and the Workflow waited for the multi-year confirmation, as designed. The
only way to answer that wait is `tasks/update` from the Tasks extension
(`handleTasksUpdate` in `src/tasks.ts`), and neither claude.ai nor ChatGPT
uses Tasks. When I confirmed, ChatGPT called `generate_sales_report` again
with `confirm: "CONFIRM"`. That passed step 20's billing confirmation, but
it started a second run, also waiting. So in a client without Tasks a
multi-year report waits until it times out.

This dates from step 14, not step 20. The prompt still passes by its rule
(the right tool, and the progress widget shows the wait). It is logged here
instead of fixed during the eval pass, because a change in `src/` would mean
re-running all four sets. The fix for a later change: give clients without
Tasks a way to answer the wait, for example a `confirm_report` tool (or a
`reportId` input on `generate_sales_report`) that checks the same company
and starting user as `handleTasksUpdate` and sends the same Workflow event.

## Production walkthrough (build prompt 7)

On 2026-12-21, on production (`learn-mcp-step-20`), with a real test-mode
purchase in the Stripe sandbox. Screenshots are in `screenshots/`;
`claude.png` and `chatgpt.png` are the checklist shots.

How it went in claude.ai (`claude-1` to `claude-8`):

| Check | Result |
| --- | --- |
| `get_my_plan` on Free | Free, 0 of 1 sales reports |
| A report that uses the whole month's limit | Asked to confirm (it's 100% of the limit), then ran |
| A second report | Refused as a tool error: "Plan limit reached", the reset date, and the `/billing` link |
| Upgrade | `upgrade_plan` returned a Stripe test Checkout link, opened outside the chat |
| After paying with Stripe's test card | Pro, active, 1 of 20 reports |
| The report that was refused | Ran, with no confirmation (1 report is 5% of Pro's limit) |

In ChatGPT (`chatgpt-1`), with the production plugin connected (I checked
both calls went to "Stockroom Step 20", not the staging plugin),
`get_my_plan` showed the same company on Pro with 2 of 20 reports. The
first plan card stayed blank while the text answer was right; it drew the
second time I asked.

That company was already on Pro, so for the limit in ChatGPT
(`chatgpt-2-limit-reached.png`) I created a second test user, whose new
company starts on Free, and connected it as another account on the same
plugin. `get_my_plan` showed Free with 0 of 1 reports. The 2026 report
asked to confirm, then ran. For a 2025 report ChatGPT first answered from
the plan it had already seen, without calling the server; asked to try
anyway, `start_sales_report` came back with the server's own error: "Plan
limit reached: your company has used 1 of the 1 sales reports in its Free
plan this month, so this didn't run and nothing was charged."

What went wrong, and what I learned:
- **The upgrade didn't apply at first.** Production's
  `STRIPE_WEBHOOK_SECRET` didn't match its Stripe endpoint, so every
  webhook got a 400 ("Invalid Stripe signature") while staging returned 200
  for the same events. Two of my secret updates had gone to the wrong
  Cloudflare account, from a terminal still logged in to it. Checking the
  Worker's version list after each `secrets update` would have shown that
  no new version appeared. After the secret was rolled and set correctly,
  resending the first `checkout.session.completed` gave a 200 and the plan
  became Pro.
- **Four Pro subscriptions now exist for one company.** While the plan
  still showed Free, `/billing` kept offering the upgrade, and each attempt
  created another Checkout and subscription. Production tracks one.
- **The webhook signing secret was pasted into a chat.** It has to be
  rolled again and updated on production.

Bugs found, and fixed afterwards on 2026-12-21 (not yet deployed: a change
in `src/` needs a new eval pass before CI deploys it):
1. `customer.subscription.deleted` moved the company to Free even if
   another of its subscriptions was still active. Now a subscription event
   changes the plan only if it's about the subscription the plan comes from
   (`company_plans.stripe_subscription_id`, read by `trackedSubscriptionId`
   in the webhook's transaction). An event about any other subscription is
   recorded in the audit log as not applied. Test: "keeps a paying
   company's plan when another of its subscriptions is canceled".
2. `/billing` started a new Checkout for a company that already paid, and
   `upgrade_plan` did too while Neon still said Free. Now `startCheckout`
   refuses a company that pays, checking Neon and then Stripe itself
   (`hasLiveSubscription` in `src/billing/stripe.ts`), which knows about a
   payment before its webhook reaches Neon. Both `/billing` and
   `upgrade_plan` then send the admin to Stripe's billing portal, and the
   page shows no Upgrade buttons for a company that pays. Test: "gets no
   second checkout: it is sent to the billing portal instead". The Stripe
   half isn't covered by a test, because the tests never call Stripe.

The three extra Pro test subscriptions can now be canceled without
dropping the company to Free, once this change is deployed.

## Practice

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 A, 7 C, 8 D, 9 D, 10 A, 11 C, 12 B, 13 D, 14 C, 15 B

## Reflection

- **What I learned:** How Stripe Checkout, webhook verification and company-level usage limits work together to monetize an MCP app securely.
- **What was hard and how I got past it:** Understanding how to keep the server's billing state in sync with Stripe's subscription changes. I worked through the webhook flow and tested different scenarios until I understood it.
- **What I will learn next on my own:** How to build a complete, production-ready MCP app in step 21, with reliable billing, security and a professional user experience.
