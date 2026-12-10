---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in company — pull this month's totals and recent orders, show them with the right widget, and write a short narrative summary with recommendations. Use when the user asks for a "monthly sales review", "sales recap", "how did we do this month", or wants commentary alongside a sales summary rather than just the raw numbers.
---

# Monthly sales review

This skill orchestrates several of this server's own tools to produce a
short, numbers-backed narrative, instead of dumping a table and leaving the
reader to write the summary themselves.

## Steps

1. **Get the trend.** Call `get_sales_summary` with `groupBy: "month"` to see
   how this month compares to recent months. Call it again with
   `groupBy: "product"` and `groupBy: "customer"` to find this month's
   standout product and standout customer. Each call already renders an
   interactive chart — don't restate every row in prose, just pull out the
   one or two numbers the narrative needs.

2. **Pull a few concrete orders.** Call `list_orders` with `fromDate` and
   `toDate` set to this month's range, so you can mention a couple of real
   orders by customer and product rather than speaking only in totals. This
   also renders an interactive table — again, reference it rather than
   re-listing every row.

3. **Check this company's own threshold, if useful.** `get_company_settings`
   returns this company's `salesThreshold` and `fiscalYearStart`. If the
   month's revenue is notably above or below it, say so.

4. **Look for anything that needs explaining.** If a number looks unusual —
   unusually heavy discounting, a cluster of returns, a customer ordering
   far outside their usual pattern — call `search_sales_policy` with a short
   question about it, so any explanation you give is grounded in this
   company's own policy rather than a guess.

5. **Write the narrative.** Two to four sentences: what happened this month,
   the one standout worth naming (best product or best customer), and one
   concrete, specific recommendation for next month. Every number in the
   narrative must come from a tool call made in this conversation — never
   estimate, round creatively, or recall a figure from an earlier turn
   without re-checking it.

6. **If this company has its own playbook** (the `company-playbook` skill,
   when it's available), follow its sales targets and terms instead of
   generic ones — e.g. compare this month against *that* company's own
   target, not a guessed-at industry number.

## What this skill does not do

It never invents numbers, never calls `create_order` or any other
write tool, and never substitutes for `search_sales_policy`'s own
cite-or-abstain behavior — if nothing in the policy is close enough to
cite, say so plainly rather than filling the gap with a guess.
