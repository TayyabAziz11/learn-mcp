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
the only caller of `src/db.ts`, through `forTenant`. (Stockroom Inventory
has one shared tier, so the step 7 to 20 tier lookup and step 20's billing
lookups are gone.) Every other module — `src/inventory.ts`,
`src/purchase-orders.ts`, `src/settings.ts`, `src/audit.ts`, the
Workflow in `src/po-workflow.ts`, every tool handler in `src/index.ts` —
receives an already-connected, already-scoped `client: Client` as a plain
function parameter and never constructs its own connection.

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

Every call to a KV namespace's `get/put/delete` uses a key built by
`tenantKey(caller, ...)` (`src/tenant.ts`) — never a hand-written string.
Stockroom Inventory has no KV binding today (company settings are read from
Neon on each call); the rule stays so a cache added later starts right.

**Why:** a hand-written key is one typo away from `org:${orgId}:settings`
for one company colliding with another's, or from silently dropping the
org prefix altogether and leaking one company's cached setting to every
other company that asks.

### 4. Durable Object names are only built with `tenantObjectName()` /
`tenantCompanyObjectName()`

Every `.getByName(...)` call on `UserState` (the rate limit and the
purchase-order draft) uses a name built by one of these two helpers (`src/tenant.ts`) from the verified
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

- **`src/index.ts`** — every tool, the widget resources and the `fetch`
  handler. Delegates all actual work to the modules below; never queries
  Postgres outside `forTenant`, never builds a KV/DO key by hand (rules
  2–4 above).
- **`src/db.ts`, `src/tenant-router.ts`, `src/tenant.ts`** — the tenancy
  layer: opening a scoped connection, resolving the caller, the key/name
  helpers, and `currentMembershipRole` for background re-checks. Everything
  else depends on these three; these three depend on nothing else in `src/`.
- **`src/inventory.ts`, `src/purchase-orders.ts`, `src/settings.ts`** — the
  data layer: plain functions taking an already-scoped `client` and
  returning typed results. No tenancy decisions of their own; no knowledge
  of MCP at all. Every purchase-order status change goes through
  `transition()` in `purchase-orders.ts`.
- **`src/auth.ts`, `src/cimd-transport.ts`, `src/confirmations.ts`** — auth
  and confirmation sealing. The only places that read `BETTER_AUTH_SECRET`
  / `CONFIRMATION_SEAL_KEY` from `env`.
- **`src/audit.ts`, `src/observability.ts`** — the audit log (every tool
  call, written once in `fetch`, and the Workflow's own actions as
  `service:po-workflow`) and the structured logs and trace spans.
- **`src/user-state.ts`** — the one Durable Object class (rate limit and
  purchase-order draft), named only via rule 4's helpers. It holds no
  business record: a draft becomes one only when submitted to Neon.
- **`src/po-workflow.ts`** — the one Workflow class, one run per purchase
  order. It reads the order from Neon at every step and never trusts an
  event's payload.
- **`widgets/`** — the four React screens; built by
  `scripts/build-widgets.ts` into `src/widgets.generated.ts`. Widgets never
  import anything from `src/` except the generated bundle and the resource
  URI constants in `src/widgets.ts`, and they change data only through the
  server's own tools.
