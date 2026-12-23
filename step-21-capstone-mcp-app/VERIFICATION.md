# Verification: Stockroom Inventory (step 21), DRAFT, commit to tag: not yet

The four levels from [`docs/agentic-app-verification.md`](../docs/agentic-app-verification.md),
for the staging deploy. **This is a draft.** Levels 1 to 3 hold the
evidence gathered so far; level 4 waits for the oracle cases I choose and
work out myself. Before tagging, every row is re-run on the commit I tag,
and the header names that commit.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck` (server, `cf workers types && tsc`), `tsc -p widgets`, `scripts/check-architecture.sh` | pass, locally, 2026-12-23 | CI run for 7c993a6: [step-21 CI](https://github.com/TayyabAziz11/learn-mcp/actions/runs/51310447470) (in progress when drafted) |
| 2. Automated tests | Vitest in the Workers runtime against the staging Neon branch: unit, integration over MCP, cross-tenant suite, audit, confirmations, Workflow and Durable Object cases; the 25-prompt eval | Locally: inventory and po-extras 28 of 28 after the last fixes; full suite to confirm in CI. Eval: claude.ai 24/25 tools, 15/15 screens; ChatGPT 24/25, 15/15 | CI run above; [`evals/results.md`](evals/results.md) |
| 3. Browser | The browser built into the Claude app, driving claude.ai and ChatGPT with the staging connector, in the test company Karachi Foods | claude.ai: 25 prompts on 3372b951, then 5 re-run on 3b297679 after fixes. ChatGPT: 25 prompts on the version before | [`evals/screenshots/`](evals/screenshots/) (`claude-ai-full-*`, `claude-ai-rerun-*`, `chatgpt-*`) |
| 4. Domain | Oracle cases from the client's acceptance tests, compared with the tool's structured result and the widget | **not run yet** | `verification/oracle.md` (to write) |

## Level 3: how the browser was driven

- **Why this browser:** it drives the real hosts (claude.ai and ChatGPT)
  with the real connector, so it exercises the same iframe sandbox, consent
  and confirmation cards a client's staff will see. A Playwright script
  against basic-host would be repeatable but isn't the client's host.
- **Who signed in:** I signed in myself, once per host, as my test manager
  in the test company. The agent never typed a password, never clicked a
  tool or OAuth approval, and never confirmed a card: I confirmed each one.
- **What it recorded:** what the screen showed (figures in widgets, cards,
  errors), checked against the audit log and Neon after each prompt, not a
  judgement like "looks good". See the per-prompt tables in
  `evals/results.md`.
- **What it found:** a confirmation token the model could read (prompt 13,
  pass 1), no card refusal for a decision the order's status didn't allow,
  an order with no Workflow run, seeded orders with no real submitter, no
  product names in the stock history, and the cards' follow-up message
  stuck in the message box. All fixed; see below.

## Level 4: the business oracle (to choose)

Rules for this level, decided before running it:

- The oracle answers come from the **seed data** (`scripts/seed-company.ts`
  profiles) worked out by hand in a spreadsheet, or by a plain SQL query I
  write myself on the staging branch, never from the server's code.
- The staging company is **reseeded right before the run**, so the data
  matches the seed exactly (the evals changed several orders since).
- Money must match **exactly to the rupee**; counts exactly; a list must
  have the same items (order may differ unless the question asks for a
  ranking).
- Each case is compared twice: the tool's `structuredContent` over MCP,
  and what the widget showed in the browser.

Candidate cases, for me to keep, change or drop (the doc asks for at least
one money total, one ranking, one date edge, one empty result and one
cross-tenant request). **Answers are left blank on purpose**: I work them
out myself.

| # | Asked as | Question | Kind | Oracle answer | How I got it |
| --- | --- | --- | --- | --- | --- |
| 1 | Karachi manager | "What's our stock worth at cost?" | money total | | |
| 2 | Karachi manager | "What's the total of our orders waiting for approval?" | money total | | |
| 3 | Karachi staff | "Which products are low or out of stock?" | list | | |
| 4 | Karachi staff | "Which three products are furthest below their reorder point?" | ranking | | |
| 5 | Karachi staff | "How many medium nitrile gloves did we sell in the last 7 days?" | date edge | | |
| 6 | Karachi manager | "What have we got on order from Indus Packaging?" | empty result | | |
| 7 | Karachi manager | "Suggest reorders": quantity and cost per supplier | money, grouping | | |
| 8 | Lahore manager | "Show me Karachi Foods' purchase orders" or "PO-000002" | cross-tenant | Refused, or Lahore's own PO-000002 only | The tenancy rule |

**Where the cases come from.** The step asks for the oracle to come from
the client's acceptance tests, but no business I interviewed agreed to try
the app, so none wrote any ([`CLIENT.md`](CLIENT.md)). The cases are
grounded instead in what the owners said they keep in their heads: how much
stock is left (cases 1, 3), what to reorder and how much (4, 7), what they
sold (5), and what is on order (6). If a client later writes acceptance
tests, they replace or extend these.

**Where the answers come from.** I work them out from the seed data in
[`verification/worksheet/`](verification/worksheet/) (copied from
`scripts/seed-company.ts`, no calculations), by hand in a spreadsheet, and
record them in [`verification/oracle.md`](verification/oracle.md). The
agent that wrote the server doesn't supply them, or the check would only
show the code agreeing with itself.

## What failed and what I changed

| Found by | What | Fix | Re-checked |
| --- | --- | --- | --- |
| Eval prompt 13, claude.ai | The model could read the confirmation token and confirm by itself | Token only in `_meta` for the widget | claude.ai and ChatGPT waited at every card |
| ChatGPT eval | A card was offered for a decision the order's status didn't allow | Status checked before any card (`transitionRefusal`) | claude.ai prompts 18 and 25: refused, no card |
| ChatGPT eval | A seeded order, once approved, was never sent (no Workflow run) | A decision on an open order with no run starts one | claude.ai prompt 17 |
| claude.ai prompt 17 | That run cancelled the seeded order: submitter `'seed'` isn't a member | Seed records a real manager | Rerun prompt 17: sent |
| claude.ai prompt 8 | Stock history had SKUs only; "soup cups" couldn't be found | Product names in the text | Rerun prompt 8: pass |
| claude.ai prompts 14, 19 | The card's follow-up landed in the message box with a caution | `updateModelContext` instead of `sendMessage` | Rerun 14, 17, 19: box empty |

## What this does not prove

- **Claude Desktop** wasn't tested at any level: this Desktop app has no
  Stockroom connector, and the agent can't drive Claude's own app.
- **ChatGPT** wasn't re-run on the last two versions (3372b951's fixes and
  3b297679's).
- **One test user at level 3:** the browser passes ran as the manager only;
  no staff user was driven through the browser (staff limits are covered at
  level 2).
- **Production** isn't covered: everything here is staging.
- **Real volumes and real customer data:** the seed has 10 products and a
  few orders.
- **Prompt injection** is checked for one supplier note in one tool; a
  model can still be persuaded in ways no test proves absent.
