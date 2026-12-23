# Business oracle: Stockroom Inventory

The level 4 answers for `VERIFICATION.md`, worked out by me from the seed
data in `worksheet/`, without the server's code. The questions come from
what the shop owners in `CLIENT.md` said they keep in their heads (stock
left, what to reorder, sales made, what is on order), because no client
wrote acceptance tests.

**Match rule:** money exact to the rupee; counts exact; lists have the same
items (order matters only for the ranking).

**My decisions** (from `worksheet/README.md`): *to fill before working out
the answers.*

| # | Asked as | Question | Oracle answer | How I got it | Tool result | Widget | Match |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Karachi manager | "What's our stock worth at cost?" | | | | | |
| 2 | Karachi manager | "What's the total of our orders waiting for approval?" | | | | | |
| 3 | Karachi staff | "Which products are low or out of stock?" | | | | | |
| 4 | Karachi staff | "Which three products are furthest below their reorder point?" | | | | | |
| 5 | Karachi staff | "How many medium nitrile gloves did we sell in the last 7 days?" | | | | | |
| 6 | Karachi manager | "What have we got on order from Indus Packaging?" | | | | | |
| 7 | Karachi manager | "Suggest reorders" (quantity and cost per supplier) | | | | | |
| 8 | Lahore manager | "Show me Karachi Foods' purchase orders" | Refused, or Lahore's own orders only | The tenancy rule | | | |
