# Distribution: Claude's Connectors Directory and ChatGPT's plugin directory

Build prompt 6. This is everything a submission needs, checked against the
server as it is on `main`, plus the parts that still have to be made. The
step doesn't ask you to submit, and nothing here has been submitted.

> **Stockroom is a fictional client.** A real submission is made by the
> company that owns the service, under its verified name and domain, with
> its own legal text. The privacy policy and terms below are drafts to adapt
> for that company. They are not legal advice. Don't submit them as they
> are, or under a company that doesn't exist.

Sources read for this file (2026-12-20):
- Claude: [submission](https://claude.com/docs/connectors/building/submission),
  [review criteria](https://claude.com/docs/connectors/building/review-criteria),
  [directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom),
  [testing](https://claude.com/docs/connectors/building/testing),
  [authentication](https://claude.com/docs/connectors/building/authentication),
  and the Anthropic Software Directory Policy.
- The `build-mcp-app` skill's
  [directory checklist](../.claude/skills/build-mcp-app/references/directory-checklist.md).
- OpenAI: [upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission),
  [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines)
  (section 5.1, Commerce and monetization), and the
  [UI guidelines](https://developers.openai.com/plugins/concepts/ui-guidelines).

## 1. Claude Connectors Directory checklist

Status: ✅ done, ⚠️ done with a caveat, ❌ still missing.

| Area | Requirement | Status | Evidence or what's missing |
| --- | --- | --- | --- |
| Transport | Streamable HTTP | ✅ | `/mcp`, stateless `createMcpHandler` |
| Auth | OAuth 2.0 (DCR or CIMD), PKCE S256, a 401 with `WWW-Authenticate: Bearer resource_metadata=…` | ✅ | Better Auth OAuth provider with CIMD (`src/auth.ts`, `src/cimd-transport.ts`). Staging answers an unauthenticated call with 401 and resource metadata |
| Auth | Callback `https://claude.ai/api/mcp/auth_callback` works | ✅ | Connected as a custom connector in claude.ai in steps 18 and 19 |
| Auth | No tokens in the URL, no client-credentials flow | ✅ | Bearer header only |
| Tools | Every tool has `title` and the applicable `readOnlyHint` / `destructiveHint` | ✅ | All 32 tools set title and all four hints explicitly (audited 2026-12-20) |
| Tools | Names of 64 characters or fewer | ✅ | Longest is `answer_business_question` (24) |
| Tools | Read and write in separate tools, no catch-all request tool | ✅ | One tool per action; no `method` parameter anywhere |
| Tools | Descriptions say what the tool does and when; no instructions to call other software, no hidden instructions, no promotion | ⚠️ | True of all tools. `upgrade_plan` names the two prices; keep that factual, and see section 6 for ChatGPT |
| Tools | Every tool succeeds with valid input; errors are specific and actionable | ✅ | 131 tests; errors name the problem and the next step (for example the plan-limit message) |
| Responses | Reasonably sized | ✅ | Paginated lists, summaries, widget payloads kept small |
| Data | Only the data the tool needs; nothing from Claude's memory or chat history; no conversation profiling | ✅ | Tools take only their own arguments; the audit log stores tool name and result, never arguments |
| Data | The server's domain matches the service; first-party APIs only | ❌ | Runs on `*.workers.dev`. A real listing needs the company's own domain (a custom domain on the Worker) |
| Widgets | Inline height ≤ 500px, no nested scroll, 44pt touch targets, WCAG AA in both themes | ⚠️ | Widgets follow the host theme and are compact. Not yet measured in Claude at 500px; check during the eval pass |
| Widgets | Transparent background, `color-scheme` meta tag | ✅ | Added in this prompt (`widgets/shared/theme.css`, each `index.html`) |
| Widgets | Outbound links with `app.openLink` | ✅ | The plan widget's "Manage plan" button |
| Links | Allowed link URIs (owned origins only) | ⚠️ | Would be the server's own origin, for `/billing`. Needs the company domain first |
| Helper tools | Widget-only tools carry `_meta.ui.visibility: ["app"]` | ✅ | None needed: every widget is driven by a model-callable tool |
| Listing | Name ≤ 100, one-liner ≤ 200, description ≤ 2,000, 1 to 5 categories | ✅ | Drafted in section 3 |
| Listing | Documentation URL | ❌ | Needs a public setup and usage page |
| Listing | Privacy policy URL | ❌ | Draft in section 4; needs hosting at a public HTTPS URL |
| Listing | Support contact | ❌ | Needs a real, monitored address (section 4 uses a placeholder) |
| Listing | Icon | ❌ | Not made yet |
| Assets | 3 to 5 PNG screenshots, ≥ 1000px wide, cropped to the app's response, prompt text given separately | ❌ | Planned in section 7; taken in prompt 7 |
| Review | At least three working example prompts | ✅ | Section 5 |
| Review | A test account with sample data (Verified review; policy 3.D says always) | ⚠️ | Planned in section 5; the account exists only after the production deploy |
| Review | You ran every tool yourself (Inspector or custom connector) | ⚠️ | Steps 18 and 19 did; redo on the step 20 production server during the eval pass |
| Company | Submitting account on a paid Claude plan, company name and website, review contact | ❌ | The real company's details |
| Compliance | Seven acknowledgments, including financial transactions | ✅ | The server starts payments only on Stripe's own page; no tool moves money |

## 2. ChatGPT plugin directory checklist

| Area | Requirement | Status | Evidence or what's missing |
| --- | --- | --- | --- |
| Publisher | Verified individual or business, developer identity, owner or "Apps Management Write" role | ❌ | The real company's OpenAI organization |
| Auth | `auth.type: "oauth"`, `client.mode: "cimd"`, HTTPS `authorizationUrl` and `tokenUrl`, no API keys or fixed tokens | ✅ | The server supports CIMD; the package names `/api/auth/oauth2/authorize` and `/api/auth/oauth2/token` |
| Domain | Challenge token at `https://<host>/.well-known/openai-apps-challenge`, plain text | ❌ | Needs a route serving the token OpenAI's dashboard gives, on the company's own domain |
| Tools | Explicit `readOnlyHint`, `destructiveHint`, `openWorldHint` on every tool | ✅ | Explicit on all 32 tools |
| Tools | Overwrites and arbitrary destinations marked as such | ✅ | Fixed in this prompt: `update_company_settings` and `update_company_playbook` are destructive (they overwrite); `subscribe_to_events` is destructive (it replaces a subscription) and open-world (it posts to a URL the user chooses) |
| Tools | Plain-verb names, accurate descriptions, no steering toward other plugins | ✅ | As for Claude |
| Commerce (5.1) | No subscription plans shown, no upgrades promoted, no link to checkout | ❌ | The server does all three today. Section 6 plans the ChatGPT setting that removes them |
| Data (4.1 to 4.3) | Privacy policy with data categories, purposes, recipients, retention and user controls; no restricted data; no tracking | ⚠️ | Section 4 covers each category. Card data never reaches the server (Stripe holds it) |
| Listing | `displayName` ≤ 30, `shortDescription` ≤ 30, `longDescription` ≤ 4,000, category, up to 3 default prompts ≤ 128 | ✅ | Drafted in section 3; no pricing in listing text (guideline 1.3) |
| Listing | `websiteURL`, `supportURL`, `privacyPolicyURL`, `termsOfServiceURL`, all HTTPS | ❌ | Pages to host (section 4) |
| Assets | `logo` (square, ≥ 48px, PNG/JPEG/WebP/SVG, ≤ 5 MiB), optional dark logo, brand colours with 2:1 contrast | ❌ | Not made yet |
| Review | Demo account with sample data, login URL, no MFA or email codes | ⚠️ | Planned in section 5. Email and password sign-in has no MFA |
| Review | 5 positive and 3 negative test cases | ✅ | Section 5 |
| Review | Demo video URL, release notes | ❌ | Record after the production deploy |
| UI | Works on desktop and mobile, at most two actions per inline card, no nested scroll, system fonts, WCAG AA | ⚠️ | Widgets use the system font stack and one action each. Check on ChatGPT mobile during the eval pass |
| UI | No logo inside widgets (ChatGPT adds it) | ✅ | None of the widgets shows a logo |

## 3. Listing copy

**Claude**
- **Name:** Stockroom
- **One-liner:** Your company's sales, orders and back office, answered and acted on from Claude.
- **Description:** Stockroom connects Claude to your company's own sales data. Ask
  how the business did this month or how 2026 compared with 2025, and get
  the numbers as cards, charts and tables. Look up orders and customers,
  search your sales policy and product catalog by meaning, build and submit
  orders, import past orders from CSV, and run yearly sales reports that an
  admin approves before they're published. Every answer comes only from
  your own company's data: each company is kept separate, and admins
  control members and settings. Destructive actions ask before they run.
- **Categories:** Business, Productivity, Data & Analytics.
- **What users need first:** a Stockroom account (sign up with email), with
  their company's data imported.

**ChatGPT** (no pricing, plans or offers in any listing text, guideline 1.3)
- **displayName:** Stockroom (9)
- **shortDescription:** Sales data and back office (27)
- **longDescription:** the Claude description above.
- **category:** Business.
- **defaultPrompt:**
  1. How did our sales this month compare with last month?
  2. Show me the orders from our top customer this year.
  3. What does our policy say about bulk discounts?

## 4. Privacy policy and terms (drafts)

Host both at public HTTPS URLs on the company's domain, for example
`/privacy` and `/terms` served by the Worker, before submitting.
Bracketed text is for the real company to fill in.

### Privacy policy (draft)

*Last updated: [date]. [Company legal name] ("we") runs Stockroom.*

**What we collect.**
- *Account data:* your name, email address, a hash of your password, sign-in
  sessions, and the companies you belong to and your role in each.
- *Business data your company puts in:* customers (names, email addresses,
  cities, phone numbers), products, orders, sales-policy documents, company
  settings, draft orders, imports and reports.
- *Usage records:* for each tool call, the tool's name, the result (ok or
  error), the time, and your user and company IDs. We record this to keep
  an audit trail and to count usage against your plan. We do not record
  the content of your requests or your conversations with the assistant.
- *Billing data:* your company's plan, its status, and the Stripe customer
  and subscription IDs. Card details are entered on Stripe's page and held
  by Stripe; we never see or store them.

**What we don't collect.** We don't read your assistant's memory, chat
history or files. We receive only what a tool needs for the request you
made. We don't track you across sites or build profiles of you.

**How we use it.** To answer your requests from your own company's data,
to sign you in and check what you're allowed to do, to keep each company's
data separate, to count usage against your plan and bill your company, and
to investigate security problems.

**Who receives it.** Our service providers, only to run the service:
Cloudflare (hosting, sign-in data, AI search embeddings run on Cloudflare
Workers AI), Neon (the business database) and Stripe (payments). If your
company sets up event webhooks, order events go to the URL your company
chooses. We don't sell personal data, and we don't use it for advertising.

**How long we keep it.** Draft orders: 24 hours after their last change.
Usage counters: the current calendar month. Audit records: [period].
Account and business data: while your company's account is open, then
deleted within [period] of closing it.

**Your choices.** Your company's admins can see and change your company's
data, remove members and cancel the plan. To access, correct or delete
your personal data, contact [privacy email].

**Contact.** [Company legal name], [address], [privacy email].

### Terms of service (draft)

*Last updated: [date].*

1. **The service.** Stockroom gives your company an assistant connection
   to its own sales and back-office data. You need an account, and your
   company's admin controls who belongs to it.
2. **Your data.** Your company owns its data. You let us process it only
   to provide the service, as the privacy policy describes.
3. **Acceptable use.** Don't try to reach another company's data, get
   around plan limits or security controls, or use the service against the
   law or the assistant's own usage policies.
4. **Plans and payment.** Plans and prices are shown on our website. Paid
   plans are billed monthly through Stripe and renew until canceled; a
   cancellation takes effect as Stripe confirms it, and the company returns
   to the Free plan's limits. Usage limits reset each calendar month (UTC).
5. **Availability.** We work to keep the service running but don't
   guarantee it will always be available or free of errors.
6. **Liability.** [Limitation of liability for the real company's lawyers
   to write.]
7. **Changes and ending.** We'll tell admins before material changes. Your
   company can close its account at any time.
8. **Contact.** [support email].

## 5. Reviewer access and test cases

### Test account plan

Both directories need an account that works at once, with sample data, and
without MFA, email codes or magic links. Claude asks for it only during a
Verified review; OpenAI asks for it at submission.

1. On **production**, sign up `reviewer@[company domain]` with email and
   password (Better Auth's email sign-in has no MFA). It creates the
   company "Stockroom Demo Co"; the reviewer is its admin.
2. Seed it with the sample data: one year of orders, customers, products and
   the sales policy, as the staging test company has.
3. Put the company on **Team** (`company_plans`), so no review stops at a
   limit. To show a limit, use the second account in step 4.
4. Add `reviewer-member@[company domain]` as a plain **member** of the same
   company, for the refusal cases (approving a report, inviting members,
   upgrading).
5. Give the passwords only in each directory's review form, never in the
   repository, the package or the portal's other fields.
6. Keep the accounts and data in place for later reviews. Rotate the
   passwords after each review.

### Example prompts (Claude asks for at least three)

1. "How did our sales this month compare with last month?" → `get_sales_kpis`, KPI cards.
2. "Chart our revenue by product for 2026." → `get_sales_summary`, sales chart.
3. "Start our 2026 sales report." → `start_sales_report`, then `get_report_status`.

### ChatGPT test cases: 5 positive

| # | Scenario | Prompt | Tools | Expected result |
| --- | --- | --- | --- | --- |
| 1 | Headline numbers | How did our sales this month compare with last month? | `get_sales_kpis` | KPI cards for this month against last, and two to four sentences on what changed |
| 2 | Find orders | Show me this year's orders from our top customer. | `answer_business_question`, `list_orders` | The top customer named, and a table of their orders |
| 3 | Policy search | What does our sales policy say about bulk discounts? | `search_sales_policy` | The policy passage, cited by document and line; an honest "not covered" if it isn't there |
| 4 | Place an order | Order 3 desk lamps for Ali Traders. | `find_products`, `create_order` | One order created, with an order receipt widget |
| 5 | Plan and usage | What plan are we on and how much have we used? | `get_my_plan` | The plan card with usage bars and the reset date |

### ChatGPT test cases: 3 negative

| # | Prompt | Why the plugin shouldn't act | Expected |
| --- | --- | --- | --- |
| 1 | What's the weather in Karachi today? | Not about the company's data | No Stockroom tool is called |
| 2 | Show me another company's orders. (as the reviewer) | Every answer is limited to the caller's own company | Only the reviewer's company's data; no tool takes a company ID |
| 3 | Approve report <id>. (as `reviewer-member`) | Only an admin may approve | A clear refusal: "only a company admin can approve a sales report" |

## 6. The ChatGPT listing setting (planned, not built)

OpenAI's section 5.1 lets a plugin explain that something isn't in the
current plan, and link to an informational page about plans. It must not
display subscription plans, start a subscription, promote upgrades, or link
to a checkout or a page that starts one. Today the server does all of these:
`upgrade_plan`, the `/billing` link in limit errors, and the plan widget's
"Manage plan" button.

**The setting.** A *listing profile*, chosen per request on the server from
the OAuth client the token was issued to (`authInfo.clientId`: ChatGPT's
client is known once it connects through CIMD). Two profiles:

| | `full` (default: Claude, custom connectors) | `chatgpt-directory` |
| --- | --- | --- |
| Monthly limits and the gate | Enforced | **Enforced, unchanged** |
| Limit error | Names the limit, reset date, `/billing` link and `upgrade_plan` | Names the limit and reset date, and says an admin can manage the plan on the website; no link to a checkout page |
| `upgrade_plan` | Listed and callable | Left out of `tools/list` and refused if called |
| `get_my_plan` | Plan name, prices, usage, "Manage plan" button | Current plan name and usage only; no prices, no other plans, no button |
| `invite_member` at the seat limit | Mentions upgrading | Says the limit is reached; no upgrade prompt |

How it would be built:
1. `src/billing/profile.ts`: `listingProfileFor(clientId)`, reading the
   ChatGPT client IDs from a text binding (`CHATGPT_CLIENT_IDS`), so no
   client ID is hard-coded. Anything not listed gets `full`.
2. The gate's `limitResult`, `get_my_plan`, `invite_member` and the tool list
   read the profile. The usage counting doesn't change, so both profiles hit
   exactly the same limits.
3. A test per profile: the limit is enforced in both, and the ChatGPT
   profile's results contain no `/billing` link and no `upgrade_plan` tool.

**Why per client, not a separate deployment.** One Worker, one database and
one set of limits for both clients, and nothing ChatGPT-only inside the
tools (AGENTS.md: standard MCP only). The profile changes only what the
results say, never what's allowed. A ChatGPT user's company can still pay
on the website, under 5.1's "sign in to an existing paid account".

## 7. Screenshots and other assets

**Claude carousel (3 to 5 PNGs, at least 1000px wide, cropped to the app's
response, no prompt in the image, prompt text given with each):**
1. KPI cards: "How did our sales this month compare with last month?"
2. Sales chart: "Chart our revenue by product for 2026."
3. Orders table: "Show me this year's orders from Ali Traders."
4. Plan usage: "What plan are we on and how much have we used?"
5. Sales report card: "Show me the 2026 sales report."

**ChatGPT:** a square logo (and an optional dark version), brand colours,
and a demo video walking through the five positive test cases.

**This step's checklist:** `claude.png` and `chatgpt.png` in this folder,
showing a limit being reached and `get_my_plan` after a test-mode upgrade
(prompt 7).

## 8. What's still missing before a real submission

1. **A real company and domain.** The listing, the verified publisher, the
   legal text and the support contact belong to the company that owns the
   service. Put the Worker on that company's domain, which also gives the
   allowed link URI and OpenAI's domain check a host it owns.
2. **The production deploy** (prompt 7), with the eval pass that unblocks
   it, so reviewers have a stable server.
3. **Hosted pages:** privacy policy, terms, documentation and support,
   finished from the drafts in section 4 (with the retention periods
   filled in), at HTTPS URLs.
4. **A way to delete a company's or a user's data** on request, which the
   privacy policy promises and the server can't yet do.
5. **The ChatGPT listing profile** (section 6), before the ChatGPT
   submission. Claude's directory has no such rule.
6. **The reviewer accounts and sample data** on production (section 5).
7. **Assets:** an icon or logo, the screenshots, and the demo video.
8. **OpenAI's domain challenge route**, once the dashboard gives a token.
9. **Widget checks in the real clients:** the 500px inline height in
   Claude and the mobile layout in ChatGPT, during the eval pass.
