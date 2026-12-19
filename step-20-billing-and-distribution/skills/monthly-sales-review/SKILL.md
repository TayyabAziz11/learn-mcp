---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in company — pull this month's totals and recent orders, show them with the right widget, and write a short narrative summary with recommendations. Use when the user asks for a "monthly sales review", "sales recap", "how did we do this month", or wants commentary alongside a sales summary rather than just the raw numbers.
---

# Monthly sales review

This skill orchestrates several of this server's own tools to produce a
short, numbers-backed narrative, instead of dumping a table and leaving the
reader to write the summary themselves.

## Steps

1. **Get the headline numbers.** Call `get_sales_kpis` with
   `period: "month"`. It renders KPI cards with this month's revenue, order
   count, average order and active customers, each against last month. This
   is the top of the review: the user sees it first.

2. **Get the trend.** Call `get_sales_summary` with `groupBy: "month"` to see
   how this month compares to recent months. Call it again with
   `groupBy: "product"` or `groupBy: "customer"` only if the narrative needs
   this month's standout product or customer. Each call already renders an
   interactive chart — don't restate every row in prose, just pull out the
   one or two numbers the narrative needs.

3. **Pull a few concrete orders.** Call `list_orders` with `fromDate` and
   `toDate` set to this month's range, so you can mention a couple of real
   orders by customer and product rather than speaking only in totals. This
   also renders an interactive table — again, reference it rather than
   re-listing every row.

4. **Check this company's own threshold, if useful.** `get_company_settings`
   returns this company's `salesThreshold` and `fiscalYearStart`. If the
   month's revenue is notably above or below it, say so.

5. **Look for anything that needs explaining.** If a number looks unusual —
   unusually heavy discounting, a cluster of returns, a customer ordering
   far outside their usual pattern — call `search_sales_policy` with a short
   question about it, so any explanation you give is grounded in this
   company's own policy rather than a guess.

6. **Write the narrative.** Two to four sentences: what happened this month,
   the one standout worth naming (best product or best customer), and one
   concrete, specific recommendation for next month. Every number in the
   narrative must come from a tool call made in this conversation — never
   estimate, round creatively, or recall a figure from an earlier turn
   without re-checking it.

7. **If this company has its own playbook** (the `company-playbook` skill,
   when it's available), follow its sales targets and terms instead of
   generic ones — e.g. compare this month against *that* company's own
   target, not a guessed-at industry number.

## Showing the dashboard

Each tool above renders its own widget, and together they are the
review's dashboard. Call them in the order above so the widgets appear
top to bottom as a reader expects:

| Tool | Widget it shows |
| --- | --- |
| `get_sales_kpis` | KPI cards: the headline numbers |
| `get_sales_summary` | Bar chart of revenue by month, product or customer |
| `list_orders` | Table of this month's orders, with Load more |
| `answer_business_question` | Table answering one named question, if you need one |

Let the widgets carry the numbers. The narrative is 2 to 4 sentences
that say what the widgets mean, not a second copy of them: no tables or
bullet lists of figures, no section headings, and no separate document or
report. A recommendation, when asked for, is one of those sentences. In a client that
doesn't show widgets, the same tools return text, and the review still
works.

## What this skill does not do

It never invents numbers, never calls `create_order` or any other
write tool, and never substitutes for `search_sales_policy`'s own
cite-or-abstain behavior — if nothing in the policy is close enough to
cite, say so plainly rather than filling the gap with a guess.
