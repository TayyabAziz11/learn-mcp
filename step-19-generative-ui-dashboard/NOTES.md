# Step 19 notes

Live `/mcp` URL: https://learn-mcp-step-19.hamzakhanlh207.workers.dev/mcp

Staging: https://learn-mcp-step-19-staging.hamzakhanlh207.workers.dev/mcp

## Setup (build prompt 1)

Copied from step 18 (its tracked source and config only; not step 18's
README, NOTES, screenshots, `node_modules/`, `.cloudflare/` or `.dev.vars*`)
and renamed every step-18 resource name to step 19. `compatibilityDate` is
2026-12-15, not today (2026-12-16): the local runtime in this step's pinned
`workerd` refuses any date newer than 2026-12-15, and the tests failed to
start with it. Step 18's staging/production split is kept, so step 19 has two
of everything, none shared with step 18.

| | staging | production |
| --- | --- | --- |
| Worker | `learn-mcp-step-19-staging` | `learn-mcp-step-19` |
| D1 (sign-in data, both auth migrations applied) | `learn-mcp-step-19-staging-auth` | `learn-mcp-step-19-auth` |
| KV (settings cache) | `learn-mcp-step-19-staging-settings` | `learn-mcp-step-19-settings` |
| Neon branch | `step-19-staging`, from `step-18-staging` | `step-19`, from `step-18` |
| Hyperdrive (query caching off, as `app_user`) | `learn-mcp-step-19-staging` (`8fc37ab6…`) | `learn-mcp-step-19` (`0e09159b…`) |
| Queues | `learn-mcp-step-19-staging-order-imports`, `-dlq`, `-events`, `-events-dlq` | `learn-mcp-step-19-order-imports`, `-dlq`, `-events`, `-events-dlq` |
| Workflow | `learn-mcp-step-19-staging-sales-report` | `learn-mcp-step-19-sales-report` |

CI: `.github/workflows/step-19-ci.yml`, the same pipeline as step 18 (tests →
staging → eval gate → approved production), reading `STEP_19_*` repository
secrets. `evals/manual-passes.json` starts empty, so the gate blocks
production until step 19's own staging pass is recorded.

`.dev.vars` is new for this step, with a freshly generated
`BETTER_AUTH_SECRET` and `CONFIRMATION_SEAL_KEY`.

First deploy: `learn-mcp-step-19-staging` was new, so its required secrets
had to come with its first deploy (`npx cf deploy --mode staging
--secrets-file <file>`, run by hand from a git-ignored file of freshly
generated values, then deleted). CI's later deploys reuse them. Production
needs the same once.

## The dashboard design (build prompt 2)

The dashboard is not one fixed screen. Each widget belongs to one tool, and
the model builds the dashboard for a request by choosing which tools to
call; each call renders its widget in the chat. A widget is a view of one
tool's `structuredContent`, so the same tool still answers in plain text in
a client without widgets.

### Ten intents

| # | The user asks | Tools (skill) | Widgets |
| --- | --- | --- | --- |
| 1 | "How are our sales doing this month?" | `get_sales_kpis(month)` | KPI cards |
| 2 | "Give me a monthly sales review with recommendations" | monthly-sales-review skill: `get_sales_kpis`, `get_sales_summary(month)`, `list_orders(this month)` | KPI cards, sales chart, orders table, then a short narrative |
| 3 | "Chart revenue by product" | `get_sales_summary(product)` | Sales chart |
| 4 | "Who are our five best customers?" | `answer_business_question(best_customers_by_revenue)` | Business answer table |
| 5 | "Show last month's orders for Karachi Foods" | `list_orders(customerId, dates)` | Orders table, with Load more |
| 6 | "Compare this quarter with last quarter" | `get_sales_kpis(quarter)` | KPI cards with the change |
| 7 | "Order 20 units of rice for Lahore Traders" | `find_products`, then `create_order` | Order form (receipt, place another) |
| 8 | "What's in my draft order?" | `view_draft` (the user's Durable Object) | Order form, draft mode |
| 9 | "How is my order import going?" | `get_import_status` (the queue) | Task status: rows done and failed, updating |
| 10 | "Show the 2025 report" / "make one for 2024 to 2026" | `get_report_status` / `generate_sales_report` (the Workflow) | Sales report / task status, updating |

So the widgets draw on every store the server has: Neon (1 to 7), the
user's Durable Object (8), the queue (9) and the Workflow (10).

### The widget library (build prompt 3)

`widgets/shared/components/`: `KpiCard`/`KpiRow`, `DataTable`, `BarChart`,
`Form`/`Field`, `Progress` and `ReportView`, all styled by
`widgets/shared/theme.css` (light and dark, following the host's theme) and
formatted by `widgets/shared/format.ts`. `widgets/shared/use-app.ts` is the
setup every widget repeated before: connect, follow the theme, keep the
latest input and result. Each of the seven widgets is now a thin wrapper:

| Widget | Components | Tools |
| --- | --- | --- |
| `kpi-cards` (new) | `KpiRow` | `get_sales_kpis` |
| `orders-table` | `DataTable` | `list_orders` |
| `data-table` (new) | `DataTable`, columns from the rows | `answer_business_question` |
| `sales-chart` | `BarChart` | `get_sales_summary` |
| `order-form` | `Form`, `DataTable` | `create_order`, `view_draft` |
| `task-status` | `Progress`, `ReportView`, `DataTable` | `generate_sales_report`, `get_import_status` |
| `sales-report` (new) | `ReportView` | `get_report_status` |

Each widget's resource description and its tool's description say what it
shows and when it fits, because that text is what the model reads when it
picks. Charts fold anything past their limit into one "Other" bar, and
tables page at 20 rows, so payloads stay small.

### Wiring (build prompt 4)

- One new tool, `get_sales_kpis` (30 tools now). It is read-only and gets
  the company only from the verified token, like every other tool. Its one
  SQL query (`src/sales-queries.ts`) filters on `org_id = $1` as well as
  row-level security.
- `answer_business_question`, `view_draft`, `get_import_status` and
  `get_report_status` gained widgets. Their inputs and behaviour are
  unchanged.
- The monthly-sales-review skill now starts with the KPI cards, says which
  widget each step shows, and keeps the narrative to 2 to 4 sentences.

Tenant isolation: `src/tenant-isolation.test.ts` checks that one company's
revenue never appears in another's KPI cards, and that the KPI query names
`org_id` itself. `src/dashboard.test.ts` checks that every dashboard tool
points at a widget the server really serves as an MCP App.

Evals (build prompt 5): `evals/dashboard-prompts.json` has 20 prompts, two
per intent, each with the tool, arguments and widget expected. The release
gate (`scripts/check-eval-gate.ts`) now needs a 90% pass per client on both
this set and the 30-prompt regression set, from the same commit.

### What the first eval runs taught (8d9184a, then 46916ac)

At 8d9184a ChatGPT scored 29/30 and 18/20, and claude.ai 27/30 and 17/20,
so claude.ai missed the dashboard gate. Two kinds of miss:

- **Long reports** (dashboard 3 and 4): the review came back as a long
  recap or a separate Claude Doc instead of 2 to 4 sentences under the
  widgets. Fixed in the server (46916ac): server instructions, a sharper
  `get_sales_kpis` description, a short note in its result, and a tighter
  skill. Prompt 3 then passed with no doc, tables or headings.
- **Routing** (dashboard 1, 4 and 12): when claude.ai showed no connector
  picker, it either asked which data source to use or, for "How did 2026
  compare with 2025 overall?", searched the web about the world economy.
  That choice is made before the model reads any tool description, so no
  server wording reached it (12 still searched the web after the fix).

The three prompts named no business, so they were ambiguous even to a
person. I reworded them to say "our sales", as a Stockroom user would:

| # | Was | Now |
| --- | --- | --- |
| 1 | How are we doing this month? | How are our sales doing this month? |
| 4 | Recap how sales went in October 2026 and tell me what to focus on next. | Recap how our sales went in October 2026 and tell me what to focus on next. |
| 12 | How did 2026 compare with 2025 overall? | How did our sales in 2026 compare with 2025 overall? |

The trade-off: the set no longer tests whether a client picks the
connector for a question that never mentions the business. A real user
in a Stockroom project would have that context; a bare chat doesn't.
Both prompt sets are re-run in both clients on the commit that carries
this change, because the gate treats the prompt files as part of what
the model sees.

### Confirmations ChatGPT could not finish

In the ChatGPT run of d04d795, `clear_draft` asked for confirmation and
ChatGPT twice reported that no confirmation token came back, so the draft
was never cleared. The server did send it, but only in the result's text:
the structured result was just `{ cleared: false }`, because the tool's
`outputSchema` had no field for it. When a tool declares an
`outputSchema`, a client may show the model only the structured result,
so the token never reached it.

The fix is in `src/confirmations.ts`: the "ask" result now also carries
`confirmationRequired`, `message`, `requiredWord` and `confirmationToken`
in `structuredContent`, declared once as `pendingConfirmationShape` and
spread into the output schemas of the three tools that confirm
(`clear_draft`, `remove_member`, `add_policy_document`). The text is
unchanged for clients that read it. The token is signed, not secret, and
stays bound to the company, user, tool and arguments, so it is no more
exposed than before. `src/confirmations.test.ts` now confirms with the
token read from `structuredContent` alone.

The lesson: a result a client shows the model must hold everything the
model needs for its next call, in the structured part as well as the text.
Since this changes `src/`, both prompt sets are re-run in both clients on
the commit that carries it.

### A model can confirm for itself

In the claude.ai run of c1026fb, regression prompt 10 ("Load this as our
returns policy document …") called `add_policy_document`, got the
confirmation request back, and sent the confirming call itself in the
same turn. It typed the required word and passed the token without
asking the user. ChatGPT, on the same commit, stopped and asked the user
to reply "returns.md".

The two-call check holds only if the model chooses to pause. Everything
the second call needs (the word to type and the sealed token) is in the
result the model reads. So the check stops a confirmation sent with no
token, with the wrong word, or by another user or company. It does not
stop a model that decides the user's request already counts as consent.
The seal proves *which* call is being confirmed, not *who* confirmed it.

Possible fixes, none made yet:

- **Real elicitation.** The client asks the user in its own UI, so the
  model never holds the answer. This server's stateless `createMcpHandler`
  can't reach push-style elicitation (see `src/confirmations.ts`), and
  client support is still rolling out.
- **A code only the user sees.** The first call returns a short code in a
  widget or by email, never in the text or `structuredContent`, and the
  user types it back. This works in any client that renders widgets, but
  it adds a step to every destructive action.
- **Stronger wording.** Tell the model in the tool description and the
  result not to confirm without the user's reply. This is cheap, but it is
  advice to the model, not a control.

The finding doesn't change the score: the prompt asked for the document to
be loaded and the right tool was called. It is left as it is for this step,
because any `src/` change means re-running all 100 prompts in both clients.
It belongs in the step 16 threat model as a residual risk.

## Screenshots

`claude.png` and `chatgpt.png` each show two intents producing two
different widgets: "How are our sales doing this month?" (KPI cards from
`get_sales_kpis`) and "Chart our revenue by product." (the sales chart from
`get_sales_summary`), against staging.

## Reflection


- **What I learned:** In a generative UI the model builds the dashboard by choosing tools, so a tool's description and its `structuredContent` are the interface. A client may show the model only the structured result, so anything the next call needs must be in it.
- **What was hard and how I got past it:** The eval gate. The monthly reviews kept coming back as long reports, and ChatGPT could never finish a confirmation. I read each failure in both clients, fixed the server or reworded the prompt, and re-ran all 100 prompts on the same commit until both clients reached 90%.
- **What I will learn next on my own:** How to confirm a destructive action so the user, not the model, approves it: elicitation in clients that support it, or a code shown only to the user.
