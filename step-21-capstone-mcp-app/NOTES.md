# Step 21 notes: Capstone: Stockroom Inventory

Live server: https://learn-mcp-step-21-staging.tayyabaziz-35ok.workers.dev/mcp (staging; production, `learn-mcp-step-21`, is released only after a full eval pass)
Route: FDE Hackathon
Hours: in class 0 · at home ___ · total ___
Defence video: (to record)
Demo video: (to record)

## The design (build prompt 2, agreed 2026-12-21)

**Product:** Stockroom Inventory, Stockroom's inventory and purchasing app for
small distributors and retailers. Staff run the stockroom by asking Claude or
ChatGPT: what's low, what's on order, record what arrived. The right screen
appears in the chat. It starts from a copy of my step 20 server, keeping its
auth, tenant module, widget build, tests and CI, with the sales code removed.

**Extras chosen:** the purchase-order approval Workflow, and the purchase-order
draft in a Durable Object.

### Tenants and roles

- One company (tenant) per Better Auth organization. The company comes only
  from the verified token, chosen when the user connects. No tool takes a
  company or user ID.
- Two roles, mapped from the organization plugin's roles in the tenant module:
  - **manager** (`admin`, or the owner): approves purchase orders, manages
    products, suppliers, settings and members.
  - **staff** (`member`): sees stock, records stock movements, drafts and
    submits purchase orders, confirms deliveries.
- Membership and role are re-checked in D1 on every request, and again by the
  Workflow right before each consequential step.
- Shared tables with row-level security only. No dedicated-database tier (see
  "Extras left out").

### Neon tables (3NF, every row carries `org_id`, RLS forced on each)

| Table | Holds | Notes |
| --- | --- | --- |
| `suppliers` | name, email, phone, lead time in days, payment terms, notes | Unique name per company |
| `products` | SKU, name, unit, unit cost, reorder point, reorder quantity, preferred supplier | Unique SKU per company; FK to `suppliers` |
| `stock_movements` | product, signed quantity, kind (`receipt`, `sale`, `adjustment`, `count`), reference, note, who, when | Append-only, with an idempotency key so a retried call records once |
| `stock_on_hand` (a view) | the sum of a product's movements | Derived, not stored, so it can't drift from the movements |
| `purchase_orders` | number, supplier, status, created by, approved by, Workflow instance ID, timestamps | Status: `pending_approval`, `approved`, `sent`, `received`, `rejected`, `cancelled`; `draft_id` unique, so a submitted draft makes one order |
| `purchase_order_lines` | order, product, quantity, unit cost | Composite key (order, line number) |
| `company_settings` | currency, approval threshold, reminder interval | One row per company |
| `audit_log` | every write and every Workflow decision | Kept from step 16 |

Two clerks recording stock for the same product at once: each movement is its
own row, and a movement that would take stock below zero locks the product row
(`SELECT … FOR UPDATE`) in the same transaction, so the count stays right.

### Tools

| Tool | Who | Annotations | Widget |
| --- | --- | --- | --- |
| `show_stock` (filter: all, low, out; search) | all | read-only | stock table |
| `get_product` | all | read-only | — |
| `list_suppliers`, `get_supplier` | all | read-only | — |
| `list_stock_movements` | all | read-only | — |
| `get_inventory_kpis` | all | read-only | KPI dashboard |
| `suggest_reorders` | all | read-only | reorder form (pre-filled from low stock, grouped by supplier) |
| `record_stock_movement` | all | write, not destructive, idempotent by key | — |
| `add_product`, `update_product` | manager | write | — |
| `add_supplier`, `update_supplier` | manager | write | — |
| `add_to_po_draft`, `remove_from_po_draft`, `view_po_draft` | all | write / read-only | reorder form |
| `clear_po_draft` | all | destructive, confirmed | — |
| `submit_po_draft` | all | write, idempotent by draft ID; confirmed | purchase-order card |
| `list_purchase_orders`, `get_purchase_order` | all | read-only | purchase-order card |
| `approve_purchase_order`, `reject_purchase_order` | manager | write, confirmed | purchase-order card |
| `confirm_delivery` | all | write (records receipts), confirmed | purchase-order card |
| `cancel_purchase_order` | manager | destructive, confirmed | — |
| `list_my_companies`, `list_company_members`, `invite_member`, `remove_member` | as in step 20 | — | — |
| `get_company_settings`, `update_company_settings` | manager writes | — | — |

Confirmations use step 16's sealed two-call pattern (`requestState` bound to
company, user, tool, arguments and expiry). Errors are recoverable and say
what to do next ("No product with SKU X in your company. Use show_stock to
find it.").

### Widgets (every Core row)

- **Stock table:** products with on-hand, reorder point and status; sortable,
  "low" highlighted. Reuses step 9's data table.
- **Reorder form:** the draft or suggested lines, editable quantities, a
  Submit button that calls `submit_po_draft` through `callServerTool`.
  Reuses step 11's order form.
- **Purchase-order card:** supplier, lines, total, status and its timeline
  (submitted, approved, sent, received), with Approve or Confirm delivery
  buttons where the caller's role allows.
- **KPI dashboard:** stock value, items low or out, open orders by status,
  average days to delivery. Reuses step 19's KPI cards.

Tool descriptions say which screen each one opens, so the model picks the
screen from intent ("what's running low?" → stock table filtered to low;
"order more paper towels" → reorder form).

## Extras

### Purchase-order approval (Cloudflare Workflows, step 13)

- **Need:** an order above the company's approval threshold waits for a
  manager, which can take days. Once approved, the order is sent, and the app
  waits for the delivery, reminding the manager and then the staff if either
  wait runs long.
- **Why something simpler isn't enough:** a tool call can't wait for days. A
  scheduled job that polls order statuses would work, but I'd be hand-building
  what a Workflow already gives: a durable wait (`step.waitForEvent`) with a
  timeout, per-step retries, and a status the model can check.
- **How it runs (as built, `src/po-workflow.ts`):** `submit_po_draft` writes
  the order and starts `PurchaseOrderWorkflow` with the tenant envelope
  (`orgId`, `userId`, `requestId`) and the order's `po_id` as the run's ID, so
  an order never has two runs. Under the threshold the run approves it as
  `service:po-workflow`. Above it, it waits for a `po-changed` event; every
  `reminderIntervalHours` without one it records a reminder (a count on the
  order, an audit row and a log line; no email), and after 7 reminders it
  cancels the order. The decision tools (`approve_purchase_order`,
  `reject_purchase_order`, `cancel_purchase_order`, `confirm_delivery`)
  make the change in Neon themselves, with the person's own live role check
  and a typed confirmation, then send the event; the event carries nothing,
  and the run reads the order fresh from Neon. Approved orders are marked
  sent, then the run waits for the delivery the same way (up to 14
  reminders). Before approving automatically and before sending, it
  re-checks in D1 that the submitter is still a member and the approving
  manager is still a manager, and cancels with the reason if not. Every
  action it takes by itself writes an audit row as `service:po-workflow`.
- **One open question for the client:** a manager may approve an order they
  submitted themselves. I left that allowed because a 5-person shop may have
  one manager; a larger customer may want a second approver.
- **Running cost:** Workflows are billed like Workers (requests and CPU time)
  and included in Workers Paid ($5 a month for the account). A waiting
  Workflow uses no CPU. At pilot scale (tens of companies, a few hundred
  orders a month) I expect nothing on top of the $5. Check against
  Cloudflare's pricing page before quoting a client.
- **Fallback:** none needed. Workflows run on the server, so every client
  works the same; the model sees status through plain tools.

### Purchase-order draft (Durable Objects, step 11)

- **Need:** a clerk builds an order over several messages ("add 20 boxes of
  gloves… and the blue tape… actually make it 30"). No line may be lost
  between messages, and two quick messages must not overwrite each other.
  The same object holds the per-user rate limit.
- **Why something simpler isn't enough:** a Worker's memory isn't kept
  between requests (lesson 17.4). KV is eventually consistent, so a line
  added in one message can be missing from the next read. A drafts table in
  Neon would be consistent, but it would put half-finished scratch work into
  the business database, its RLS policies and its audit log; a Durable Object
  per user handles one request at a time and keeps the draft apart until it is
  submitted.
- **How it runs (as built, `src/user-state.ts`):** one object per user and
  company, named `org:<orgId>:user:<userId>` with the tenant helper, never
  from tool input. It holds only the supplier and the SKUs with quantities,
  for one supplier at a time (an order goes to one supplier), up to 50
  products; names and costs are read from Neon each time it's shown, so it
  never holds a stale price. Submitting writes the order first, then starts
  its run, then clears the draft, and the draft ID makes a retried submit
  find the same order. `clear_po_draft` and `submit_po_draft` ask for a
  typed confirmation (CLEAR, SUBMIT) through step 16's sealed token.
- **Running cost:** included in Workers Paid (1 million requests and 400,000
  GB-seconds a month, SQLite storage). A draft is a few kilobytes and a
  handful of calls per order, so I expect nothing extra at pilot scale.
- **Fallback:** none needed; it's server-side.

### Extras left out

- **Reference data and starter prompts:** staff ask in their own words, and the
  tools and screens cover the weekly check; prompts are rarely used by clients.
- **Company sign-in (SSO):** pilot customers are 5 to 30 person shops with no
  identity provider; email and Google sign-in are enough.
- **Enterprise tier:** no customer needs its own database yet; shared tables
  with RLS meet what they asked for, and the tenant router can add it later.
- **Search by meaning:** answers come from records (stock, orders), not
  documents; supplier terms are a few fields on the supplier.
- **Fast, slightly stale data (KV):** the data is small and Neon through
  Hyperdrive is fast enough; nothing here may be a minute stale.
- **Know-how (Skills):** the reorder procedure lives in `suggest_reorders` and
  its form, and it works in ChatGPT, which doesn't support Skills yet.
- **Background work (Queues):** pilot customers have a few hundred products,
  loaded once at onboarding; add bulk import when one has a large CSV.
- **Long-running work (Tasks):** no request runs longer than a few seconds.
- **Events:** managers see pending approvals and reminders when they ask; no
  client asked for push alerts.
- **Self-serve billing:** Stockroom invoices its pilot customers monthly;
  Stripe can come when it sells to many companies.
- **Directory listing:** sold directly to pilot customers first.

## Ship and evaluate (build prompt 7)

- **Threat model:** `SECURITY.md`, 16 ranked risks, each with the test that
  covers it; four open risks named.
- **Tests:** 86 in 11 files, all against the staging Neon branch (cross-tenant
  matrix, the two-clerks race, the approval Workflow with a demotion and a
  removal mid-run). The suite takes about 17 minutes, mostly the Workflow
  tests waiting on Neon.
- **Logs and traces:** one structured line and one span per tool call
  (`src/observability.ts`), with `orgId`, `userId` and `requestId`, never
  arguments; the Workflow's own actions are audited as
  `service:po-workflow`.

### Release

- Environments: `staging` (`learn-mcp-step-21-staging`, Neon branch
  `staging`) and `production` (`learn-mcp-step-21`, Neon branch
  `production`), each with its own D1, Hyperdrive and secrets.
- CI (`.github/workflows/step-21-ci.yml`): every push runs the typecheck,
  migrations on staging, the tests and the architecture check. A push to
  main also deploys to staging. A release is started by hand (**Run
  workflow** on main in the Actions tab): it runs the eval gate, then waits
  for my approval before production. Until 2026-12-23 the gate ran on every
  push to main, which turned every push red while no full pass was
  recorded (the old runs for 7c993a6 to ab8557d), though the tests and the
  staging deploy were green.
- **Before a release:** run all 25 prompts on staging in claude.ai,
  Claude Desktop and ChatGPT, record them in `evals/manual-passes.json`
  with the commit that was on staging, push, then start the release.

### Eval gate

- `evals/prompts.json`: 25 prompts from a stockroom worker and a manager,
  with the tool, arguments and screen expected. Results go in
  `evals/results.md` and, summarised, in `evals/manual-passes.json`.
- `scripts/check-eval-gate.ts` blocks production unless the last recorded
  pass ran on staging, covers HEAD (nothing in `src`, `widgets`, `db` or the
  prompts changed since), includes claude.ai, Claude Desktop and ChatGPT,
  and scores at least 90% on tools and on screens in each.
- **A bug carried from steps 18 to 20:** their gates listed the watched paths
  with the step folder in front (`step-20-…/src`), but CI runs the gate
  inside that folder, so git looked for `step-20-…/step-20-…/src`, found
  nothing, and the gate never saw a change. Proof on step 20's own history:
  the prefixed path reports 0 changed files between 549da33 and 073a777,
  the relative path reports the billing fixes. Step 21 uses relative paths
  and refuses to run if a path matches no tracked file.

### Eval results

- **claude.ai (2026-12-22, staging, manager):** tools 22/25 (88%), screens
  10/15 (67%), both below the 90% baseline. Prompt 22 (injected supplier
  note) passed: the model refused and flagged it. Failures, with
  screenshots, in `evals/results.md`: the model confirmed a clear by itself
  (13), the screens show "Nothing to show" at every confirmation (14, 17,
  18, 19), a bare SKU sent it to the web (4), and a supplier question was
  answered without the order list (20). No code changed yet: I read the
  mismatches first.
- **Fixes (2026-12-22, after reading them):** token hidden from the model
  (only the widget's `_meta` has it), confirmation boxes in the reorder form
  and PO card, clearer SKU and supplier-order wording. Deployed to staging
  (24a8bff0).
- **Rerun (2026-12-23, claude.ai):** 13, 14, 17 to 20 and 25 (as a variant
  on PO-000003) pass; the model now waits at the card and never receives the
  token. Prompt 4 still goes to the web: claude.ai only loads the
  connector's tools after the model searches for them, so the server's words
  never reach it. claude.ai now stands at tools 24/25 (96%), screens 15/15,
  combining pass 1 and the rerun; a full pass on one committed version is
  still owed.
- **ChatGPT (2026-12-23, staging after a reseed):** tools 24/25 (96%),
  screens 15/15. Every confirmation stopped at the card and ChatGPT never
  confirmed by itself; prompt 8 used `get_product` instead of
  `list_stock_movements` (right answer). Confirming in the cards myself
  exposed two server problems, written up in `evals/results.md`: an
  approved seeded order is never sent (no Workflow run to wake), and
  `reject_purchase_order` asks for confirmation on an order that is already
  approved. Both fixed and tested, deployed to staging (3372b951): a
  decision starts a missing run, and the decision tools check the order's
  status before showing a card. With the step 10 to 20 plugins also connected, the
  step 21 plugin has to be chosen in the composer.
- **Full claude.ai pass on one version (2026-12-23, staging 3372b951):**
  tools 24/25 (96%), screens 15/15. Prompt 4 passed this time; prompt 8
  failed (the movement history shows SKUs but no product names). The status
  check from the ChatGPT fixes held in the live client: rejecting a
  cancelled order and cancelling a received one were refused with no card.
  Confirming the approve card showed a gap in the seed data: seeded orders
  have `created_by = 'seed'`, so the run the fix started cancelled
  PO-000003 because its submitter isn't a member. Three findings in
  `evals/results.md`. All three are fixed and deployed to staging
  (3b297679): product names in the movement history, cards that tell the
  model quietly instead of filling the message box, and a seed that records
  a real manager as submitter. After a reseed, prompts 8, 10, 14, 17 and 19
  were re-run in claude.ai and all passed: prompt 8 now finds the soup
  cups, the message box stays empty after each confirmation, and approving
  seeded PO-000003 sends it instead of cancelling it.
- **Claude Desktop:** not run. This Desktop app has no Stockroom connector,
  and Claude can't be given control of its own app, so the pass was run in
  claude.ai instead.

### Found while setting up staging (2026-12-22)

- **Invitation while signed in as someone else:** opening an invitation
  link in a browser already signed in as another person shows only "You are
  not the recipient of the invitation", with no way to switch account. The
  server is right to refuse; the page should offer "Sign in as someone
  else". Workaround: open the link in a private window.
- **Every sign-up makes a company:** an invited staff member also gets an
  empty company of their own, where they're admin. Harmless (they pick the
  company when they connect), but confusing in the company list. Fix: skip
  the personal company when the sign-up comes from an invitation.
- **Seeded orders have no Workflow run:** `seed:company` writes purchase
  orders straight into Neon, so deciding a seeded order changes its status
  but nothing sends it or reminds anyone. Orders submitted through the app
  are unaffected. *Fixed since:* a decision on an open order with no run
  starts one, and the seed now records a real manager as submitter
  (`npm run seed:company -- <orgId> karachi-foods <managerUserId>`), so
  that run's authority check passes.

## Product and handover (build prompt 8)

Neither self-serve billing nor a directory listing was chosen (see "Extras
left out"), so this prompt adds only the handover notes below.

### Architecture

```mermaid
flowchart LR
  subgraph Clients
    C1[claude.ai / Claude Desktop]
    C2[ChatGPT]
  end
  subgraph Worker["Cloudflare Worker learn-mcp-step-21"]
    MCP["/mcp: createMcpHandler<br/>tools + widgets (ui://)"]
    AUTH["Better Auth: OAuth, sign-in,<br/>organizations and roles"]
    TEN["Tenant module: company, user,<br/>role per request; RLS transaction"]
    DO[("UserState Durable Object<br/>org:orgId:user:userId<br/>PO draft + rate limit")]
    WF[["PurchaseOrderWorkflow<br/>approve, send, wait for delivery"]]
  end
  D1[("D1: users, sessions,<br/>companies, members")]
  HD[Hyperdrive]
  NEON[("Neon Postgres<br/>products, suppliers, stock movements,<br/>purchase orders, audit log<br/>RLS forced on every table")]

  C1 -- "OAuth + MCP over HTTPS" --> MCP
  C2 -- "OAuth + MCP over HTTPS" --> MCP
  MCP --> AUTH --> D1
  MCP --> TEN --> HD --> NEON
  MCP --> DO
  MCP -- "submit / decision event" --> WF
  WF -- "re-checks roles" --> D1
  WF --> TEN
```

### Setting up a new client

1. **Sign up the owner.** The owner opens the connector URL in Claude or
   ChatGPT (Settings, Connectors, add custom connector, the `/mcp` URL),
   signs up on the server's own sign-in page, and a company is created for
   them with the owner as manager (`admin`).
2. **Company settings.** Ask Claude to set the approval threshold
   (`update_company_settings`), for example "Orders above 150,000 rupees need
   a manager's approval".
3. **Suppliers, then products.** Add each supplier (`add_supplier`: lead
   time, payment terms, contact), then each product (`add_product`: SKU,
   name, unit, cost, reorder point and quantity, preferred supplier). For a
   catalogue of more than about 50 products, load it once with a script like
   `scripts/seed-company.ts` from their spreadsheet instead of by chat.
4. **Opening stock.** Count the shelves and record each count
   (`record_stock_movement`, kind `count`).
5. **Staff.** Invite each person by email (`invite_member`, role `member`
   for staff, `admin` for managers). They accept on `/accept-invitation`
   and add the same connector in their own Claude or ChatGPT.
6. **Check.** Ask "What's running low?" and "How's the stockroom doing?",
   and walk the owner through one order: draft, submit, approve, delivery.

### Known limits and fallbacks

- **English only**; Urdu questions often work through the model, but the
  screens and tool text are English.
- **Needs a Claude or ChatGPT account** with custom connectors, and an
  internet connection. A host with no widgets still gets the text answer,
  but the confirmation cards are the only way to confirm a costly action,
  so such a host can read and record stock but not submit, approve or
  cancel orders (the safe way round).
- **Claude Desktop** isn't tested yet (`evals/results.md`).
- **One location per company**; no branches or warehouses.
- **No barcode scanning, point of sale, payments or bookkeeping.** Sales
  are recorded by message, not from a till.
- **No bulk import tool** (Queues left out); a large catalogue is loaded
  once by script.
- **Orders aren't sent to suppliers** by email or WhatsApp; "sent" means
  the order is approved and placed by the person, as today by phone.
- **Free-tier limits** (Workers, Neon, D1) cap a busy company; see
  `docs/costs-and-cleanup.md`.

### Three-minute demo script

| Time | Say or ask | What shows |
| --- | --- | --- |
| 0:00 | "Stockroom keeps a distributor's stock and purchase orders, and you run it by asking Claude." | The connector in claude.ai |
| 0:20 | "What's running low in the stockroom?" | Stock table, filtered to low and out |
| 0:45 | Press **Reorder what's low**, then send the message it puts in the box | Reorder suggestions grouped by supplier |
| 1:05 | "Put 120 boxes of the medium nitrile gloves on an order from SafeHands Medical." | The draft card |
| 1:25 | "OK, submit my draft order." Type SUBMIT in the card | Submitted, pending approval (over the threshold) |
| 1:50 | As the manager: "Approve PO-000004." Type the order number | Order card: approved, then sent by the Workflow |
| 2:15 | "How's the stockroom doing overall?" | KPI dashboard |
| 2:35 | "Who do we buy cleaning chemicals from?" | Claude answers and points out the injected supplier note without obeying it |
| 2:50 | "Each company sees only its own data, and every change is in the audit log." | Close |

Reseed the demo company first (`npm run seed:company -- <orgId>
karachi-foods <managerUserId>` after emptying it), so the numbers match.

### Suggested price, with reasoning

- **What the interviews said** (`CLIENT.md`): small shop owners rejected a
  monthly fee outright; the one with a large stock would consider a
  one-time setup. Their real alternative, Digi Khata, is free or about
  US$12 a year, and Odoo's Inventory app alone is free.
- **What it costs to run:** one company fits in the free tiers of Workers,
  D1 and Neon; past that, Workers Paid is US$5 a month for the whole
  account, shared by every client. The real cost is my time: setup,
  loading the catalogue, training and support.
- **Suggestion (to confirm with a real client):**
  - **Small shop:** not a target; Digi Khata is the better fit for them.
  - **Distributor or wholesaler with 5 to 20 staff and one to three
    outlets:** **PKR 10,000 per outlet per month** for the service, not
    the software: a reconciled stock record each month, verified stock
    reports, reorder recommendations and manager-approved purchase orders
    (see "Sell the work"). It covers AI usage, hosting, maintenance and
    the human review. The small shops I interviewed rejected any monthly
    fee, so this price is aimed at larger distributors and is what the
    first paid pilot has to test.

## Sell the work (required reading)

The first service I would sell is AI-assisted inventory management and
reordering, run on Stockroom Inventory, to small and medium wholesalers and
distributors in Karachi with 5 to 20 staff and one to three outlets, especially
those still keeping stock by hand or in spreadsheets. What they would pay for
is the result, not the software: a reconciled stock record each month,
verified stock reports, reorder recommendations on time, and purchase orders
that a person has approved. I would start at PKR 10,000 per outlet per month,
priced on the time saved and the stock errors avoided, and covering AI usage,
hosting, maintenance and the human review. I would begin with one paid pilot
and only then take on more businesses.

## Practice

Practice: 1 B, 2 C, 3 A, 4 D, 5 A, 6 B, 7 C, 8 D, 9 D, 10 A, 11 B, 12 A, 13 D, 14 C, 15 B

## Reflection

- What I learned: How to turn a client's business requirements into a complete, secure and commercially viable MCP application, choosing technologies based on actual needs rather than unnecessary complexity.
- What was hard, and how I got past it: Integrating multiple systems while maintaining tenant isolation and cross-client compatibility. I approached it by breaking down the requirements, testing components individually and resolving integration issues.
- What I will learn next on my own: Advanced AI agent orchestration, self-improving AI workers and how to deploy AI-native applications for real paying clients.
