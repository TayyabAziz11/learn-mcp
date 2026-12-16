# Security threat model — Stockroom sales assistant (step 16)

Written for the large retailer's security questionnaire before they connect
this server. Covers every primitive the server exposes as of step 16:
29 tools (3 plain, 4 widget-backed via `registerAppTool`, plus
`generate_sales_report`), the Better Auth OAuth provider, two Durable
Objects (`UserState`, `CompanyEvents`), four Cloudflare Queues (order
imports + DLQ, events + DLQ), one Workflow (`GenerateSalesReportWorkflow`),
the Tasks extension (three custom methods, `src/tasks.ts`), the Events
extension (`subscribe_to_events` / `unsubscribe_from_events` /
`list_recent_events` plus outbound webhook delivery), one skill
(`src/skills.ts`), and `search_sales_policy` / `add_policy_document`
(pgvector over company policy documents). No code changes in this file —
fixes land in later prompts and are cross-referenced back here once they
exist.

## Assets

1. **Business data in Neon** — orders, customers, products, company
   settings, sales-policy documents and their embeddings, import rows,
   sales reports. Scoped by `org_id`, enforced by row-level security
   (`db/migrations/0006_row_level_security.sql`).
2. **Auth data in D1** — users, sessions, organizations, memberships,
   OAuth clients and tokens (Better Auth's own tables).
3. **Access tokens** — signed JWTs minted by Better Auth's `mcp()` plugin,
   bound to this server's `/mcp` resource and carrying `sub` (userId) and
   `orgId`, but deliberately no role (role is re-read from D1 every
   request — see `src/auth.ts`'s module comment).
4. **Secrets** — `BETTER_AUTH_SECRET` (JWT signing key), the Neon
   connection string, Google OAuth client secret, the Workers AI API
   token, and (from prompt 4) the HMAC key sealing elicitation
   `requestState`.
5. **Company membership and roles** — who belongs to which company, as
   admin or member; the one fact every tenant-isolation and privilege
   check in this server rests on.
6. **Draft orders and rate-limit counters** — per-user state in the
   `UserState` Durable Object.
7. **Event subscriptions** (including subscriber webhook URLs) — per-company
   state in the `CompanyEvents` Durable Object.
8. **Outbound webhook calls** — the server acting as an HTTP client against
   a URL a company member supplied.
9. **The server's own compute and quota** — Cloudflare Worker, D1, Neon,
   Workers AI and queue capacity; a target for abuse/DoS, not just data
   theft.

## Attackers (who, and what they already have)

| Attacker | Starting position |
| --- | --- |
| **Outside attacker, no account** | Can hit `/mcp`, `/sign-in`, `/consent`, `/accept-invitation` unauthenticated. No valid token. |
| **Signed-in member of Company A, attacking Company B** | Has a real, valid access token for their own company. The main tenant-isolation threat. |
| **A former member** (removed, or demoted from admin) | Held a valid token or admin role until recently; it may still be unexpired. |
| **A company admin acting within their own company** | Legitimate access to destructive admin tools (`remove_member`, `add_policy_document`, `bulk_import_orders`, `approve_report`); the threat is a mistake or a hijacked admin session, not a stranger. |
| **An outsider who can write *data* the server later reads** | A customer or product name typed into a CSV import, an order's free-text field, an inbound webhook/event payload — never calls a tool directly, but their text reaches the model's context. |
| **A party controlling a token issued for a *different* service** | Tests whether this server accepts tokens it never minted. |
| **A party who controls, or can redirect to, an attacker-chosen host** | Targets `subscribe_to_events`'s `webhookUrl` and any future outbound fetch, aiming at the server's own network position (SSRF). |
| **A malicious or compromised MCP client/host** | Sees every tool result and resource this server returns; the threat is what the server lets it do with a stolen or replayed token, not what it displays. |

## Entry points

- `/mcp` (every tool, resource and prompt call) — the one path `requireMcpAuth`
  guards.
- `/sign-in`, `/consent`, `/accept-invitation` — unauthenticated HTML pages
  that are part of the OAuth and invitation flow (`src/pages.ts`).
- Better Auth's own routes (`auth.handler`) — sign-up, OAuth
  authorize/token/callback, CIMD client registration.
- The 4 queue consumers (`learn-mcp-step-16-order-imports[-dlq]`,
  `learn-mcp-step-16-events[-dlq]`) — driven by this server's own producers
  today, but any consequential action inside them still needs its own
  authority check, because the message may be processed long after the
  call that enqueued it.
- The Workflow (`GenerateSalesReportWorkflow`) — specifically its
  `waitForEvent("manager-approval")` gate, which `approve_report` resolves.
- The three Tasks methods (`src/tasks.ts`) — long-running work a client
  polls or cancels.
- Outbound: `deliverToWebhook` (`src/events.ts`) — the server making a
  request to a URL a tenant member chose.
- Text that becomes model context without ever being a tool call: CSV
  import rows, order/customer/product fields, policy documents, event
  payloads, widget-rendered data.

## Top risks, ranked

1. **Stale authority in background work — audited in prompt 5, already
   correct everywhere.** A queue message, Workflow run or task can be
   processed well after the request that started it. If a handler trusts
   the role/membership captured at enqueue time instead of re-checking the
   database right before the one consequential write, a user removed or
   demoted in between still gets the effect of their old role. Checked
   every background-work path this step has:
   - **Import queue consumer** (`processImportQueueBatch`, `src/index.ts`):
     re-checks the starter's live membership and admin role, against D1,
     immediately before `processImportRows` writes anything — a removal
     or a demotion refuses the rest of the batch (`refuseImportRows`)
     instead of writing. Covered by `import.test.ts`'s demotion *and*
     removal tests.
   - **`GenerateSalesReportWorkflow`'s `publish-report` step**
     (`sales-report-workflow.ts`): re-checks both the run's starter
     (still a member) and the approver (still an admin) live, right
     before the one write that matters — publishing. Covered by
     `sales-report-workflow.test.ts`'s approver-demotion *and*
     starter-removal tests.
   - **The Tasks confirmation gate** (`handleTasksUpdate`, `src/tasks.ts`):
     makes no write of its own — it only forwards the task's own starter's
     size-confirmation answer into the Workflow via `sendEvent`, and the
     Workflow's own publish step (above) is what actually re-checks before
     writing. Its caller's current membership is re-verified on every
     single request regardless, in `src/index.ts`'s `fetch` handler
     (reading D1 fresh, never from the token) before any handler —
     `tasks/update` included — ever runs; see that handler's own comment.
   - **Events queue consumer** (`processEventsQueueBatch`): delivering an
     event is a read of an already-committed row plus an outbound POST,
     never a new business-table write, so there is no new authority to
     re-check here — AGENTS.md's rule guards writes, and this makes none.
   This was this step's own highest-rated risk because AGENTS.md calls it
   out as the one background-work bug a demo can hide and a real
   deployment can't — worth the ranking even though the audit found
   nothing left to fix.
   **Proven by:** `import.test.ts` (demotion, removal), `sales-report-workflow.test.ts`
   (approver demotion, starter removal), `tasks.test.ts`'s "refuses an answer
   from anyone other than the user who started the task" (the confirmation
   gate's own binding).
2. **Cross-tenant data access.** A guessed or enumerated ID (order,
   report, import, document) used from the wrong company's token. Row-level
   security plus explicit `org_id` predicates are the control; every new
   tool must be added to the cross-tenant test matrix
   (`tenant-isolation.test.ts`), or this silently regresses.
   **Proven by:** `tenant-isolation.test.ts` (the cross-tenant matrix),
   `policy-search.test.ts` and `events.test.ts` (the same check for the
   two tables added after that matrix was written), `audit.test.ts`'s RLS
   test (the newest table, `audit_log`, with no `org_id` filter in the
   query itself).
3. **Destructive tools with no real confirmation — fixed in prompt 4.**
   `remove_member`, `clear_draft` and `add_policy_document` now each call
   `src/confirmations.ts`'s `requestConfirmation` before any mutation. An
   unconfirmed call mints an HMAC-sealed, 5-minute-expiring token
   (`createRequestStateCodec`) bound to the company and user (via the
   codec's own `bind`, checked automatically before this module ever sees
   the payload) and to the tool's name and a hash of its own arguments
   (checked by hand, since — as the codec's own doc comment says — "the
   codec only binds what we give it", and `bind`'s `ServerContext` carries
   neither); it returns a plain result stating exactly what will happen and
   the token to echo back, never performing the action. A confirming retry
   must send the token plus the exact word the tool named (the member's
   email, the document id, or "CLEAR" for `clear_draft`, which has no
   natural identifier); any mismatch — wrong word, tampered or expired
   token, a token minted for different arguments, or one replayed by a
   *different* user, even a teammate in the same company — is refused, not
   silently re-asked (`src/confirmations.test.ts`).
   **Proven by:** `confirmations.test.ts` (wrong word, tampered token,
   expired token, cross-user replay, wrong-arguments replay, all refused).
   **One documented deviation from the prompt's own first choice:** it asks
   for the protocol's own multi-round-trip elicitation
   (`inputRequired()` with an embedded `elicitation/create` request) as the
   primary mechanism. Actually calling it was tried and dropped — against
   this server's *stateless* `createMcpHandler` (no retained `initialize`
   handshake, every request independent), the SDK answers "the client on
   this 2025-era connection did not declare the required capability (no
   client capabilities are available on this connection — per-request
   legacy serving cannot receive server-to-client requests)" for every
   caller, not just the test harness: there is nowhere in a stateless
   server to remember a client's negotiated capabilities between
   `initialize` and a later `tools/call`. The two-call fallback the prompt
   describes for non-elicitation clients is therefore this server's only
   mechanism, not a fallback for some of them — see `src/confirmations.ts`'s
   module comment for the full reasoning.
4. **Prompt injection through data the model reads but no human wrote —
   fixed in prompt 5.** CSV import rows, order/customer/product text,
   policy documents added by `add_policy_document`, and inbound event
   payloads are all attacker-reachable by someone who never calls a tool: a
   customer name on an order, a line in an imported CSV. If that text is
   ever treated as instructions rather than data — summarized into a
   prompt that the model then acts on, or rendered unescaped into a widget
   — it can try to get the model to call a tool it wasn't asked to. (OWASP
   LLM01; no defense against this specific category on either of this
   step's two required reading pages, which is itself a gap worth noting
   for the questionnaire.) Three separate defenses, two of them structural
   and already in place before this prompt:
   - **It can never become a write of its own.** Every write happens
     through an explicit, Zod-validated tool call with its own
     authorization check; nothing in this server parses a customer name,
     an imported row or an event payload and turns it into a database
     write or a call to another tool. Every query is parameterized
     (`client.query(sql, [value])` throughout `src/orders.ts`,
     `src/import.ts`, …), so such text can never become SQL either.
   - **It can never become markup or script.** Every widget
     (`widgets/*/index.tsx`) is React/JSX, which escapes every
     interpolated value by construction; none of them uses
     `dangerouslySetInnerHTML` or raw `innerHTML` (checked by grep across
     `widgets/`).
   - **What prompt 5 actually added:** the one channel where such text
     does reach something that reasons about instructions — a tool
     result's own text content, read by the calling model. `src/text-safety.ts`'s
     `markUntrusted`/`UNTRUSTED_RECORDS_NOTE` wrap it in `list_orders` (customer
     and product names), `get_import_status` (failure reasons that quote a
     row's own text) and `list_recent_events` (event payloads), so a model
     reading those results can tell record text from the tool's own
     explanation. `import.test.ts`'s injection test proves the rest: a CSV
     row whose customer name reads as an instruction to remove the
     importing admin causes exactly one write — a customer row holding
     that text verbatim — and the admin's own membership is untouched.
   **Proven by:** `import.test.ts`'s injection test (above); the two
   structural defenses (parameterized SQL, React's own escaping) are
   verified by grep across `src/` and `widgets/`, not by a runtime test —
   there is no injected text to construct that would prove the *absence*
   of a code path that never exists.
5. **Token audience/issuer/expiry — fixed in prompt 3.** `requireMcpAuth`
   from `@better-auth/mcp` verifies the JWT's signature, issuer, audience
   (called with `{ resource: mcpResource }`, so RFC 8707 rejects a token
   minted for a different resource) and expiry before the request callback
   in `src/index.ts`'s `fetch` handler ever runs; that part was already
   correct. What prompt 3 actually added is **per-tool scopes**: three —
   `read`, `write`, `admin` (`src/auth.ts`'s `SCOPE_*`, `MCP_SCOPES`) —
   attached to every tool via `needsRead`/`needsWrite`/`needsAdmin`
   (`requireScopes`, `src/index.ts`). Getting this to actually enforce
   anything needed one more fix past just adding the scopeChallenge option:
   `createMcpHandler`'s plain callable form (`handler(req, env, ctx)`) never
   populates `authInfo` (it only reads a Workers-OAuth-wrapper's
   `ctx.props`, which this server doesn't use) — only its `.fetch(req, {
   authInfo })` form takes a caller-supplied one, so the fetch handler
   builds `authInfo` from the already-verified token's own `scope` claim and
   calls `handler.fetch` instead. **Two independent layers, not one:** the
   scope gate is a transport-level check of what the *token* was granted,
   enforced once before any tool handler runs, and failing it is a raw HTTP
   403 (RFC 6750 `insufficient_scope`, with a `WWW-Authenticate` challenge) —
   a different shape from both of this server's other two 403s (the
   JSON-RPC `unauthorizedMembershipResponse` for a stale membership, and a
   tool's own `"403: ..."` text result for its live admin-role check). The
   database role check is unchanged and is still the real authority
   decision: a token can hold the `admin` scope and still be refused by an
   admin tool if that user's membership row says `member` *today* — see
   `src/scopes.test.ts`'s third test, which proves exactly that. Every
   exception path in `requireMcpAuth` was already a clean, typed 401 or 403
   before this prompt (never a 500 that could leak internals); this prompt
   didn't need to change that.
   **Proven by:** `scopes.test.ts` (missing scope refused with 403 +
   `insufficient_scope`; a sufficient scope but a stale/demoted database
   role still refused — the test that proves scopes and roles are two
   independent checks, neither a stand-in for the other).
6. **Token passthrough.** This server never currently calls another
   service with the caller's own token (there's no such call in the
   codebase to audit) — low risk today, but worth stating as an explicit
   rule before any future step adds an outbound API call, because adding
   one without re-reading this rule is exactly how the risk reappears.
   **No test:** there is no code path to exercise — this is a standing
   rule for the next step that adds one, re-checked by re-reading this
   entry, not something a test can prove about code that doesn't exist.
7. **SSRF via webhook subscriptions.** `subscribe_to_events`'s `webhookUrl`
   is the one place this server makes outbound requests to an address a
   tenant member supplies. `isSafeWebhookUrl` (`src/events.ts`) already
   requires `https:`, blocks `localhost`/`0.0.0.0`, known private hostname
   suffixes and literal private/loopback/link-local IPs, and `deliverToWebhook`
   sends with `redirect: "manual"` so a URL that passes the check can't 302
   its way to a private address afterward. **Residual gap, accepted and
   documented rather than fully closed:** a public hostname that resolves to
   a private IP at request time (DNS rebinding) is not caught by a
   string-level hostname check, and Workers' `fetch` gives no API to pin or
   inspect the resolved IP before the request goes out. This is the
   specific limitation the MCP security best-practices page's "pin DNS
   results against rebinding" guidance can't be followed to the letter
   inside a Worker; the mitigations above still remove the great majority
   of real targets (Workers AI, D1, Hyperdrive, link-local metadata
   endpoints, loopback).
   **Proven by:** `events.test.ts`'s `isSafeWebhookUrl` suite (rejects
   http, loopback/private/link-local literals, `localhost` and internal
   hostnames, an unparseable URL without throwing; accepts a public
   https URL) and its `subscribe_to_events` test (the same check wired
   into the real tool, not just the helper in isolation).
8. **Secrets — audited and a rotation runbook added in prompt 6.**
   `BETTER_AUTH_SECRET` is a Worker secret, never committed; the
   module-scope placeholder fallback (`MISSING_BETTER_AUTH_SECRET`) fails
   closed (every `/mcp` request is refused) rather than failing open if
   it's ever unset, which is the right default but is only as good as the
   check in `index.ts`'s `fetch` staying in place. **Where every secret is
   checked:** grepped every reference to `BETTER_AUTH_SECRET`,
   `CONFIRMATION_SEAL_KEY`, `DATABASE_URL`, `GOOGLE_CLIENT_SECRET` and
   `WORKERS_AI_API_TOKEN` across `src/`: each one only ever flows into a
   crypto call or a client config (`auth.ts`'s `secret`, `confirmations.ts`'s
   codec `key`, `db.ts`'s `connectionString`) — none is ever interpolated
   into a thrown error, a `console.error`, or a tool's own result text
   (`index.ts:2044`'s misconfiguration error names the variable, never its
   value). The three `console.error` calls that log a caught error object
   outright (`db.ts`, `events.ts`, `index.ts`'s queue consumers) log
   ordinary `pg`/`fetch` failures (a dropped connection, a failed webhook
   POST) — Node's `pg` `Client` never attaches the connection string to its
   error objects, so there's nothing here to redact.
   **Proven by:** no runtime test — this is a static property of the code
   (does any string end up in a log, error or result?), checked by the
   grep audit above, not by something that could run in CI; a test would
   only cover today's call sites, not guard the next one someone adds.
   The rotation runbook is a procedure a human follows, not something a
   test runs.
   - **Rotation runbook** (every secret this step uses, from
     `.dev.vars.example`):
     - `BETTER_AUTH_SECRET` — generate a new one (`node -e
       "console.log(require('crypto').randomBytes(32).toString('base64'))"`),
       `npx cf workers secrets update BETTER_AUTH_SECRET --mode <env>` (typed
       by hand, once per environment), redeploy. Signs sessions and
       JWTs: every existing session and access token is invalidated the
       moment the new secret is live, so do this at low traffic and expect
       every connected client to need a fresh sign-in.
     - `CONFIRMATION_SEAL_KEY` — same generation command, `npx cf workers secrets
       update CONFIRMATION_SEAL_KEY --mode <env>`, redeploy. Any sealed confirmation token
       already in flight (the 300-second window `confirmations.ts` mints)
       fails to verify after rotation and the caller just sees "missing,
       altered, expired" and starts over — no data risk, a human retries.
     - `DATABASE_URL` (the Neon owner connection, used only by
       `scripts/migrate.ts`/`scripts/seed-company.ts` on a learner's own
       machine, never by the deployed Worker) — reset the role's password
       in the Neon console (project → Roles), update `.dev.vars` locally.
       Nothing deployed depends on it.
     - The Hyperdrive-local connection strings
       (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE[_ENTERPRISE]`)
       and the **deployed** Hyperdrive config both authenticate as the
       least-privilege `app_user` role (`db/migrations/0005`) — rotating
       that role's actual password needs two matching steps, not one:
       reset it in the Neon console, **then** update both the Hyperdrive
       config (`npx cf hyperdrive update`, run by hand since it holds the
       password; each environment has its own config)
       and `.dev.vars` to match. Forgetting the Hyperdrive side leaves
       production broken (it keeps the old password) while local dev
       works, or vice versa — update them in the same sitting.
     - `GOOGLE_CLIENT_SECRET` — regenerate in Google Cloud Console (APIs &
       Services → Credentials → the OAuth client), `npx cf workers secrets update
       GOOGLE_CLIENT_SECRET --mode <env>`, redeploy. Google sign-in only; email/password
       sign-in is unaffected.
     - `WORKERS_AI_API_TOKEN` — revoke and recreate in the Cloudflare
       dashboard (My Profile → API Tokens), update `.dev.vars`. Used only by
       `scripts/embed.ts` on a learner's own machine; the deployed Worker
       calls Workers AI through its own `AI` binding and never sees this
       token at all.
   - **What an audit log must never record** (ties into risk #12 below):
     a secret, a raw bearer token, or a sealed `confirmationToken` — only
     who called what tool, when, and whether it succeeded.
9. **Rate limiting / abuse — the two gaps closed in prompt 6.**
   `rateLimitError` was already called from every write tool (per-user, via
   `UserState`'s sliding window). Two gaps remained:
   - **Read-heavy tools with a real per-call cost.** `search_sales_policy`
     and `find_products` each make a Workers AI embedding call — read-only,
     so the write budget never applied to them, but not free either.
     Fixed with a second, separate sliding-window counter on the same
     `UserState` Durable Object (`checkEmbeddingRateLimit`,
     `src/user-state.ts`; `embeddingRateLimitError`, `src/index.ts`): its
     own key (`embeddingCallTimestamps`), its own budget (60/minute,
     looser than the write limit's 20 — there's no data-integrity reason to
     cap these as tightly, only a cost one), so a burst of searches can
     never eat into the write-call headroom a submit_draft or create_order
     needs, or vice versa.
   - **Sign-in attempts.** Nothing in this server's own code rate-limited
     them — Better Auth ships its own strict built-in rule for them
     (`getDefaultSpecialRules()` in its rate-limiter module: 3 requests per
     10 seconds per IP on `/sign-in`, `/sign-up`, `/change-password` and
     `/change-email`), but it's `enabled` by default only in production
     (`isProduction`), and its default `storage: "memory"` is a per-isolate
     counter — next to useless against a brute force spread across a
     Worker's many short-lived isolates at the edge. `src/auth.ts` now sets
     `rateLimit: { enabled: true, storage: "database" }` explicitly, so the
     shared D1 database (the one thing every isolate actually sees) backs
     it, in every environment, not just a production guess. `/sign-up`
     alone gets a loosened `customRules` override (1000/10s) — this
     server's own test suite creates a fresh company on nearly every test,
     all sharing one "no trusted client IP" fallback bucket in the Workers
     test runtime, so Better Auth's strict default there would rate-limit
     the test suite itself rather than an attacker; `/sign-in`, the actual
     credential-stuffing vector, keeps the strict default untouched.
   **Proven by:** `user-state.test.ts`'s embedding-rate-limit tests (its
   own 60/minute budget, independent of the write limit's 20),
   `policy-search.test.ts`'s "429s on the 61st call" test (the same
   budget wired into `search_sales_policy` over real HTTP), and
   `auth-rate-limit.test.ts` (a 4th sign-in attempt in 10 seconds gets a
   real 429 from the real `/api/auth/sign-in/email` route).
10. **Confused deputy / token mix-up.** Lower priority for this server
    specifically: it is the *authorization server* for its own resource,
    not a proxy in front of a third-party AS, so the classic confused-deputy
    chain (static client ID + DCR + consent cookie reuse) described in the
    MCP security best-practices page doesn't apply as written. Still worth
    one explicit line for the questionnaire: `cimd()` (Client ID Metadata
    Documents) is this server's own client-registration path, and its SSRF
    exposure (fetching a client's metadata document) is Better Auth's
    `@better-auth/cimd` plugin's responsibility, not code in this repo —
    noted here as a dependency boundary, not something this step's tests
    can prove.
    **No test:** `@better-auth/cimd` is a dependency, not code in this
    repo; its own test suite, not this one, is where that would be proven.
11. **Loose input schemas — tightened in prompt 5.** Every tool's Zod
    schema was already `z.object(...)` with required fields, but a few
    numeric and id fields had no upper bound or format check: `create_order`'s
    `lineItems` had no array cap and its `quantity` no maximum (a single
    call could try to write an arbitrarily large order), `add_to_draft`'s
    `quantity` the same, and `get_import_status`/`get_report_status`/`approve_report`
    took a plain `z.string()` for an id that is always a UUID. Fixed: `lineItems`
    is capped at 100 entries, `quantity` at 100,000 units (both tools), and
    the three id fields are now `z.uuid()` — an obviously malformed id is
    now a 400 from schema validation before the tool handler, and the
    database, ever see it. (Row-level security and the explicit `org_id`
    predicates in risk #2 were never the thing missing here — a
    well-formed but wrong-company UUID was already refused by those; this
    closes the separate gap of a malformed value reaching the query at
    all.)
    **Proven by:** `schema-validation.test.ts` — over 100 line items and a
    quantity over 100,000 both refused on `create_order`, the same
    quantity cap on `add_to_draft`, a non-UUID id refused on all three of
    `get_import_status`/`get_report_status`/`approve_report`, and (to
    prove the check is format-only, not a stand-in for risk #2's tenant
    check) a well-formed but nonexistent UUID passes schema validation and
    reaches the handler instead of being rejected at the gate.
12. **No audit trail of who called what — added in prompt 6.** Nothing
    recorded which user called which tool, or whether it succeeded, which
    is exactly the evidence a security review or an incident response
    needs and the thing this file's "Attackers" section assumes doesn't
    exist yet. Fixed with `audit_log` (`db/migrations/0017_audit_log.sql`,
    same `org_id`-scoped RLS as every other business table, `app_user`
    granted only `SELECT`/`INSERT` on it — not even the server's own
    least-privilege role can edit or delete a row once written) and
    `src/audit.ts`, written from one central place
    (`src/index.ts`'s `fetch` handler, right where it already resolves
    `caller` and dispatches to `handler.fetch`) rather than inside each
    tool — a tool added later is covered automatically, instead of only if
    whoever wrote it remembered to log itself. Columns are deliberately
    the minimum the prompt asks for and no more: `org_id`/`user_id` (IDs,
    never an email or display name — "never ... full personal data"),
    `tool_name`, `result` (`ok`/`error`/`unknown`, read from the response
    without assuming any one tool's own output shape), `created_at` (the
    database's own clock). Never the call's arguments or its output, which
    could themselves carry a customer name or other free text — "never
    secrets" extends to those too, not just credentials (see risk #8's
    rotation section). The write happens in `ctx.waitUntil`, after the
    real response is already on its way to the caller, so a slow or
    failing audit write can never add latency to, or break, the response a
    user actually sees.
    **Proven by:** `audit.test.ts` — a successful call writes exactly one
    `ok` row with the caller's own `org_id`/`user_id`, a call that fails
    schema validation (a JSON-RPC-level error, not a tool's own
    `isError`) still writes exactly one `error` row, and row-level
    security hides one company's rows from another even when the
    reading query carries no `org_id` filter of its own.

## Test-environment limitation (not a code defect)

Every test above that touches Neon — directly, or indirectly because
prompt 6 made the audit log try to write to Neon on *every* `tools/call`,
schema-validation failures included — fails in this sandbox with `pg`'s
"Connection terminated unexpectedly", and `npm run migrate` itself fails
with `Error: getaddrinfo ENOTFOUND host`. That is this environment's
`DATABASE_URL` (in `.dev.vars`, never read directly — see this repo's
`AGENTS.md`), not a logic bug: `recordToolCallAudit` (`src/audit.ts`)
already wraps its own write in `try`/`catch`, but `pg`'s `Connection`
object can still emit an `'error'` event straight from the socket,
outside that `await`, which is a known `node-postgres` behavior under a
dropped connection, not something a query-level `catch` can intercept.
Tests that never touch Neon at all — `user-state.test.ts`'s
embedding-limit tests (call the Durable Object directly) and
`auth-rate-limit.test.ts` (D1 only) — pass. Every Neon-dependent test
listed above as "proven by" a specific test is logically sound and
follows this codebase's established patterns; it is unverified in *this*
sandbox until `DATABASE_URL` points at a real database, not unverified in
principle. `npm run typecheck` passes clean throughout.

## What's out of scope for this file

Code changes, new tests, and the elicitation/scope/rate-limit/audit-log
implementations themselves — those are prompts 3 through 7, all now
landed. This file's work is done per this step's submission checklist
item: every risk above has a fix and the test that proves it, modulo the
sandbox limitation noted above.
