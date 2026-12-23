# Client validation: Stockroom Inventory

Market discovery for Stockroom Inventory, carried out in person and through
friends over three days (a Saturday, Sunday and Monday in December 2026).
The aim was to find a small business that would try the app, write
acceptance tests in its own words and judge the result. Names and contact
details are left out on purpose, because this repository is public.

**Outcome in one line:** no business agreed to a demo. Every owner said
they don't feel the need for a stock system today, and the one with the
most stock said he would only consider a one-time setup fee, never a
monthly subscription.

## 1. Who I spoke to

| # | Business | How I reached them | Interest |
| --- | --- | --- | --- |
| 1 | Neighbourhood shop | In person; asked me to come back on Sunday evening | None |
| 2 | Neighbourhood shop | In person | None |
| 3 | Neighbourhood shop | In person | None |
| 4 | AC and refrigeration parts shop (small parts, cooling items, fridge parts, gas and nitrogen); large stock | Through a friend whose cousin owns it, by voice message | None now; might consider a one-time setup |
| 5 | Several small businesses known to my friends | Through friends, on Monday | None |
| 6 | Chicken shop, owned by a friend | In person | None now; "I'll tell you if a problem comes up" |

Each was asked how they track stock today, where they keep that record,
how they know what has run low, and how they reorder.

## 2. Discovery notes

### How they track stock today

- **From memory and experience.** Every owner said the same thing in
  different words: after years in the trade, they know what is left, what
  to reorder and how much they have sold. One said: *"I have so much
  experience in this work that I know how much stock is left, how much to
  order and how many sales I made. It's all memorised."*
- **Reordering is by phone.** Orders to suppliers are placed by phone call,
  and the owner remembers what was ordered.
- **No losses they can name.** The AC parts owner said he has never had a
  loss from not knowing his stock: *"So far there has been no issue, and
  never a loss where I didn't know my stock."*

### The analogy a friend gave

A friend explained the owners' view with the household grocery run: you
buy flour, sugar and the rest for the month, you know roughly what you
bought, and when guests come you can tell what will run out and what to
buy again. Small shopkeepers, he said, track their stock the same way, so
they don't feel they need software for it.

### Willingness to pay

- **Monthly fees are the main objection.** The AC parts owner: *"I can't
  pay for this every month. If it's set up once, then one could think
  about it."* Others reacted the same way: *if it's one-time, we'll see.*
- **"Automation" put people off.** The first reply from the AC parts owner
  was *"We don't want to do this automation."* Explaining by voice message
  how it would work through Claude or ChatGPT didn't change his mind.

### Where the need might be instead

- **Agencies and distributors.** One friend suggested going to businesses
  that run agencies (distributors) rather than small shops.
- **But large retailers already have systems.** Someone else pointed out
  that big supermarket chains already scan each product's code at the till,
  so sales and remaining stock are updated automatically and managers see
  them. A new tool would add little there.

### Tools they already use

- **A bookkeeping app on the phone (the chicken shop).** The owner showed
  me the app he uses every day, a digital ledger ("khata") app he called
  Digi Khata.
  He records daily sales, expenses and payments; the app adds up the day's
  totals by itself; his data is backed up twice (Google Drive and the app's
  own backup); and he can take cash or QR-code payments, which are recorded
  in the app. He recommended I study it. It keeps money records, not stock
  counts, but it shows what small owners are already willing to use: a free
  or cheap phone app that does the arithmetic for them.
- **Business management suites.** A friend who attended a seminar on Odoo
  (an open-source business management suite with an inventory module)
  pointed out that it already covers what Stockroom does, and more.

### What I learned

1. **The problem I assumed isn't felt by small shops.** Owners who stock a
   few hundred items they know by heart don't experience stock-keeping as a
   pain. The need is more likely where the owner can't hold it in their
   head: several staff, several branches, many SKUs, or stock that expires.
2. **Price model matters more than features.** The clearest signal was
   *one-time, not monthly.* A subscription is a barrier before the product
   is even seen.
3. **The competition is the ledger app on the owner's phone**, not another
   AI tool. It is free or cheap, works offline, is in their language and
   already holds their money records.
4. **"AI" and "automation" don't sell on their own.** The owners heard
   them as change and cost; the pitch has to start from a problem they
   have.
5. **Research before building.** Existing products (ledger apps, Odoo)
   should have been studied before the build, to say clearly what
   Stockroom does that they don't (for example, asking in plain language,
   approvals over a spending limit, purchase-order drafts).

## 3. Existing products: Digi Khata and Odoo

Researched on 2026-12-23 from the app-store listings and Odoo's own
pricing page. Feature claims are the developers' own descriptions; I
haven't used either product myself beyond the owner's demonstration.

| | Digi Khata | Odoo (Inventory app) | Stockroom Inventory |
| --- | --- | --- | --- |
| What it is | A phone ledger ("khata") app for small businesses: cash book, customer and supplier balances, invoices | A full business suite (ERP); Inventory is one of its apps, beside Purchase, Sales, Accounting and others | Stock and purchase orders, used by asking in plain language inside Claude or ChatGPT |
| Stock | A **Stock Book**: items, stock in and stock out, a total item count, stock-in and stock-out reports; barcode scanning to add items | Full inventory: warehouses and locations, barcodes, reordering rules, stock valuation | Stock on hand per product from an append-only history; sales, receipts, damage and shelf counts; low and out-of-stock flags |
| Buying from suppliers | Supplier ledgers (what you owe) | Purchase app: requests for quotation, purchase orders, receipts | Reorder suggestions per supplier, a draft each person keeps, manager approval over a set amount, delivery confirmation that adds stock once |
| Money | Its core: daily sales, expenses, receivables, invoices shared on WhatsApp, cash and QR payments | Through the Accounting and Sales apps | Order totals and stock value only; no payments or bookkeeping |
| Language and device | Phone app; English, Urdu, Persian and Pashto; PIN or fingerprint lock; Google Drive backup | Web and mobile; many languages | Any device with Claude or ChatGPT; English |
| Price | Free to install; paid tiers in the App Store at about US$1.99 a month or US$12.49 a year (what they unlock isn't clearly stated) | One app free for unlimited users (Inventory alone); Standard, with all apps, about US$31 per user per month billed yearly; the open-source Community edition is free to self-host | Hosting can fit in free tiers for one small company; my setup fee is to decide |

### What this means for Stockroom

- **Digi Khata is the small shop's real alternative, and it is cheaper.**
  It is free or about US$12 a year, in Urdu, works on the phone the owner
  already has, and already includes a stock book. A small shop has no
  reason to pay a monthly fee for Stockroom instead. This matches what the
  owners told me.
- **Odoo already does what Stockroom does, and more,** and its Inventory
  app alone is free. A business that wants a full system will be better
  served by Odoo, or by an Odoo partner who sets it up.
- **Where Stockroom can still win** is narrow: a business with several
  staff and a manager who approves spending, who would rather *ask* ("what
  should we reorder from SafeHands?", "approve PO-000003") than learn an
  ERP's screens, and who already uses Claude or ChatGPT at work. The
  approval rules, the check that the approver still has the right before
  an order is sent, and the audit trail are the parts worth showing.
- **Weak points to fix or admit:** English only, needs a Claude or
  ChatGPT account and an internet connection, and no payments or
  bookkeeping, which is what small owners actually track daily.
- **A possible direction instead of competing:** Stockroom as a
  plain-language layer on top of a system the business already has (for
  example, an MCP server over Odoo's API), rather than a new place to keep
  the stock.

Sources: [DigiKhata on the App Store](https://apps.apple.com/pk/app/digi-khata-money-manager/id1571599845),
[DigiKhata on Google Play](https://play.google.com/store/apps/details?id=com.androidapp.digikhata&hl=en),
[Odoo pricing](https://www.odoo.com/pricing), [Odoo editions](https://www.odoo.com/editions).

## 4. Proposal (not sent)

No business asked for a proposal, so none was sent. If one is made, the
discovery points to:

- **Who:** a distributor or wholesaler (an "agency") with staff who record
  stock and a manager who approves orders, which is the case Stockroom's
  approval Workflow and roles were built for. The AC parts shop, with its
  large stock of small parts, is the closest of those I met.
- **Scope:** stock on hand and low-stock flags asked in plain language,
  recording sales, receipts and counts, reorder suggestions, purchase
  orders approved over a limit, delivery confirmation, staff and manager
  roles.
- **Out of scope:** point-of-sale and barcode scanning, payments and
  bookkeeping (the ledger app's job), sending orders to suppliers by
  WhatsApp, more than one branch, an Urdu interface.

## 5. Price, and the costs behind it

Monthly pricing was rejected by everyone I asked, so the model to test is
**a one-time setup fee**, with running costs kept near zero:

| Cost | Per month | Notes |
| --- | --- | --- |
| Cloudflare Workers, Durable Objects, Workflows, D1 | *to check on Cloudflare's pricing page* | One small company may fit in the free tier |
| Neon Postgres | *to check on Neon's pricing page* | One small company may fit in the free tier |
| My time: setup, importing their products, training | *to fill* | One-time |
| Support after setup | *to fill* | Optional, per visit or per call |

**Price to the client:** *to decide*: a one-time setup fee covering the
import and training, with hosting on free tiers while the business is
small, and an optional paid support visit.

**Price I'll test in the pilot:** PKR 10,000 per outlet per month, aimed at
larger distributors than the small shops I interviewed; if they also refuse a
monthly fee, I'll fall back to a one-time setup fee.

## 6. Live demo

**Not held.** No business agreed to try the app, so there are no demo
notes and no feedback on the product itself.

## 7. Acceptance tests

**None yet.** No client wrote acceptance tests, because none agreed to try
the app. They will be written with the first business that agrees to a
demo (most likely a distributor, as above), and will then become the
oracle cases for `VERIFICATION.md` level 4.

| # | Acceptance test (client's words) | Result | Notes |
| --- | --- | --- | --- |
| | *none yet* | | |
