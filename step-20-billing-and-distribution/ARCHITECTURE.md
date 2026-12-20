# Architecture

This server's boundaries — the rules the code already follows, now written
down and enforced by `scripts/check-architecture.sh` (step 17, build
prompt 6), which CI runs on every push. Read that script's own top comment
for exactly what it can and can't catch before trusting a clean run.

A rule here and the code it governs are never changed in the same commit
(AGENTS.md) — change the code first, confirm the check still reflects
reality, then change this file (or the other way round) as its own step.

## The five rules

### 1. Only `src/db.ts` opens a Postgres connection or sets the tenant

`src/db.ts` is the only file that calls `new Client(...)` against Neon, and
the only one that runs `set_config('app.tenant_id', ...)` — the single
query in this server that sets which company's rows row-level security
lets through for the rest of that transaction. `src/tenant-router.ts` is
the only caller of `src/db.ts`: through `forTenant` for business tables,
`forBilling` for the billing tables (step 20; always the shared database,
with `app.tenant_id` set the same way), and its two pre-tenant lookups,
`resolveTenantTier` and the Stripe webhook's `lookupBillingOrg`. Every other module —
`src/orders.ts`, `src/sales-queries.ts`, every tool handler in
`src/index.ts`, and so on — receives an already-connected, already-scoped
`client: Client` as a plain function parameter and never constructs its
own connection.

**Why:** a tool, a queue consumer, or a Workflow step that opened its own
connection could forget to set `app.tenant_id` at all, or set the wrong
one — this rule means there is exactly one place in the whole codebase
that can get that wrong, and it's small enough to audit by hand.

**Doesn't apply to:** `scripts/*.ts` (`migrate.ts`, `seed-company.ts`,
`embed.ts`, …). Those run on your own machine against the branch owner's
connection string, outside any request, and are migration/ops tooling, not
server code — `scripts/check-architecture.sh` only ever looks under `src/`.

### 2. A Postgres query only ever runs inside a `forTenant(...)` call

Every `client.query(...)` anywhere in `src/index.ts` happens inside a
`forTenant(caller, (client) => ...)` call — never on a bare client a
handler got some other way. This is what rule 1 is actually *for*: rule 1
says there's one place that can open a connection and set the tenant; this
rule says every query anywhere in a tool handler goes through that one
place, so a query can never accidentally run outside row-level security's
reach.

### 3. KV keys are only built with `tenant.ts`'s `tenantKey()`

Every call to `env.SETTINGS_KV.get/put/delete` uses a key built by
`tenantKey(caller, ...)` (`src/tenant.ts`) — never a hand-written string.

**Why:** a hand-written key is one typo away from `org:${orgId}:settings`
for one company colliding with another's, or from silently dropping the
org prefix altogether and leaking one company's cached setting to every
other company that asks.

### 4. Durable Object names are only built with `tenantObjectName()` /
`tenantCompanyObjectName()`

Every `.getByName(...)` call on `UserState`, `CompanyEvents` or
`CompanyUsage` (step 20) uses a
name built by one of these two helpers (`src/tenant.ts`) from the verified
caller's own `orgId`/`userId` — never from a tool's input arguments, and
never hand-assembled.

**Why:** a Durable Object is addressed purely by its name string. If a
tool ever took an id as input and used it to build that name, a caller
could ask for (and get back) another user's draft order or another
company's event subscriptions just by knowing or guessing that id — this
rule means the name can only ever come from the token-verified caller,
never from anything the caller typed.

### 5. No tool's `inputSchema` has an `orgId` or `userId` field

Every tool, resource and prompt gets the caller's identity from
`getCaller()` (`src/tenant.ts`), resolved fresh from the verified access
token on every request — never from an argument a tool declares and a
caller fills in.

**Why:** this is this server's actual multi-tenancy boundary (AGENTS.md's
"Where the tenant comes from"). If a tool ever accepted `orgId` as an
input, any caller could simply pass a different company's id and read or
write its data — there would be no token check left to stop them. This
rule means that mistake can't be introduced one tool at a time without the
architecture check catching it.

## Folders, in one sentence each

- **`src/index.ts`** — every tool, resource, prompt and the `fetch`/`queue`
  handlers. Delegates all actual work to the modules below; never queries
  Postgres outside `forTenant`, never builds a KV/DO key by hand (rules
  2–4 above).
- **`src/db.ts`, `src/tenant-router.ts`, `src/tenant.ts`** — the tenancy
  layer: opening a scoped connection, resolving the caller, and the
  key/name-building helpers. Everything else depends on these three;
  these three depend on nothing else in `src/`.
- **`src/orders.ts`, `src/sales-queries.ts`, `src/sales-report-queries.ts`,
  `src/policy-search.ts`, `src/policy-documents.ts`, `src/schema-info.ts`,
  `src/settings.ts`, `src/playbook.ts`, `src/import.ts`** — the data layer:
  plain functions taking an already-scoped `client` and returning typed
  results. No tenancy decisions of their own; no knowledge of MCP at all.
- **`src/auth.ts`, `src/cimd-transport.ts`, `src/confirmations.ts`** — auth
  and confirmation sealing. The only places that read `BETTER_AUTH_SECRET`
  / `CONFIRMATION_SEAL_KEY` from `env`.
- **`src/billing/`** — step 20's billing. `stripe.ts` is the only module that
  reads `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` or calls Stripe;
  `webhook.ts` is the only code that changes a company's plan, and only from
  a signed Stripe event; `checkout.ts` and `routes.ts` start checkouts for a
  company's admin, outside the chat. `usage.ts` is the only module that
  reaches the `CompanyUsage` object or charges a company's usage: its gate
  runs once in `index.ts`'s `fetch` before the MCP handler, so no tool
  charges itself, and `meters.ts` says what each tool call costs.
  `src/billing-queries.ts` is billing's data layer, used only inside
  `forBilling`.
- **`src/user-state.ts`, `src/company-events.ts`, `src/company-usage.ts`** —
  the three Durable Object classes, named only via rule 4's helpers.
  `CompanyUsage` holds a copy of the plan; Neon stays its source of truth.
- **`src/sales-report-workflow.ts`** — the one Workflow class.
- **`widgets/`** — the React widget sources; built by
  `scripts/build-widgets.ts` into `src/widgets.generated.ts`. Widgets never
  import anything from `src/` except the generated bundle and the resource
  URI constants in `src/widgets.ts`.
- **`skills/`** — the per-company and shared skill content, built by
  `scripts/build-skills.ts`. Plain reference text; never trusted as
  instructions (see `src/skills.ts` and the `update_company_playbook`
  tool's own description).
