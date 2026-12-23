# Oracle worksheet

The seed data for the `karachi-foods` company, copied from
`scripts/seed-company.ts` with **no calculations**, so I can work out the
level 4 answers in `VERIFICATION.md` myself. Open the CSV files in Excel or
Google Sheets and fill the columns marked *(you fill)*.

- `products.csv`: the 10 products. Opening stock arrived 30 days before
  the seed ran; the sales add up to `total_sold`.
- `orders.csv`: the three purchase orders, one row per line.
- `sales-schedule.csv`: when the seed records each product's six sales
  (days before the seed ran) and how it sizes them.

Decisions to write down before filling anything in:

1. Does a **received** order (PO-000001) add stock on top of
   `opening_receipt − total_sold`? Look at what the seed writes to
   `stock_movements`, not at what a tool says.
2. "Low" means on hand at or below the reorder point; "out" means zero.
   Is a product at zero also "low" in my answer?
3. "Furthest below the reorder point": in units, or as a share of the
   reorder point?
4. "Last 7 days": counted from when the seed runs, so the staging company
   must be reseeded right before the comparison.
5. Should a reorder suggestion leave out a product already on an open
   order?

The answers and how I got them go in `../oracle.md`.
