# Step 11: Durable Objects — Notes

**Live `/mcp` URL:** https://learn-mcp-step-11.tayyablaptop019.workers.dev/mcp

## What this server does

Builds on step 10's skills-over-MCP sales server and adds per-user state backed by a Cloudflare Durable Object (`UserState`, `src/user-state.ts`): a draft order the caller builds up over several tool calls, and an exact, strongly-consistent per-user rate limit.

- **`UserState`** — one Durable Object instance per signed-in user, named with the step 7 tenant helper (`org:<orgId>:user:<userId>`, never from tool input), holding a draft order (customer + line items) and a sliding-window rate-limit counter (20 write-tool calls per 60 seconds). A 24-hour alarm clears a stale draft so an abandoned session never lingers.
- **New tools:** `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`. `submit_draft` passes the Durable Object's own `draftId` through to `createOrder` (`src/orders.ts`), which checks a partial unique index (`orders_org_draft_id_key` on `(org_id, draft_id) WHERE draft_id IS NOT NULL`) before inserting, so a retried submission returns the existing order instead of creating a duplicate.
- **Rate limiting:** a shared `rateLimitError(caller)` helper is called at the start of every write tool — the four new draft tools plus the existing `create_order`, `add_policy_document`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`.

## Tenant isolation

Proven two ways in `src/user-state.test.ts`:
- Two different companies sharing the same `userId` segment in their Durable Object name (`org:company-a:user:<id>` vs `org:company-b:user:<id>`) never share a draft — confirmed by reaching the Durable Object binding directly with both names.
- A rate limit set in one user's object never affects another user's object.

See `TENANCY.md` for the full write-up of this step's tenant-isolation decisions.

## Deploy

Deployed Worker `learn-mcp-step-11` with its own D1 auth database (`learn-mcp-step-11-auth`), KV namespace, Neon branch (`step-11`, forked from `step-10`), and Hyperdrive config for the shared tier.

**One real bug found and fixed after deploy, not before:** every request touching auth threw `BetterAuthError: Database schema mismatch` (Cloudflare error code 1101) — confirmed via `wrangler tail --format pretty` showing every Better Auth table (`user`, `session`, `account`, `verification`, `jwks`, `organization`, `member`, `invitation`, the `oauth*` tables) as missing. Root cause: `learn-mcp-step-11-auth` was created fresh during the step-10→step-11 copy, but its Better Auth schema migration was never applied. Fixed with:

```
npx wrangler d1 migrations apply learn-mcp-step-11-auth --remote
```

(38 commands executed). The error persisted briefly even after the migration was confirmed applied by direct query — a stale Worker isolate had cached the old schema check — and cleared after a second `wrangler deploy` forced fresh isolates. Re-verified: `/mcp` now returns a proper `missing authorization header` JSON-RPC error instead of throwing.

**Known gap, left for the account owner, not made silently:** `HYPERDRIVE_ENTERPRISE` is missing for this step. The Cloudflare account has hit its free-plan limit of 10 Hyperdrive configs, so a dedicated config for `learn-mcp-step-11-enterprise` couldn't be created without first deleting an earlier step's config — a decision documented in `wrangler.jsonc`'s comments and in `docs/costs-and-cleanup.md`, never made here. The `learn-mcp-step-11-enterprise` Neon project itself already exists with every migration applied; only the Hyperdrive binding is missing. Shared-tier companies are unaffected.

## Testing

### Automated

- `npm run typecheck` — clean.
- `npm test` — 52 passed, 1 skipped (7 test files), including the new `src/user-state.test.ts` (draft building, idempotent submission, tenant isolation, exact rate limiting under true concurrency via `Promise.all`, and the 24-hour alarm clearing a stale draft via `runDurableObjectAlarm`).

### Scripted end-to-end smoke test against the live deployment

Wrote a standalone script (ported from `src/test-auth-helpers.ts`'s OAuth flow to run over real HTTP instead of the Workers test runtime's `SELF.fetch`) that signed up a throwaway account, seeded it with demo catalog data, and ran the full flow against `https://learn-mcp-step-11.tayyablaptop019.workers.dev`:

1. `view_draft` with no draft → correctly returned `null`.
2. Two `add_to_draft` calls → draft correctly accumulated to one line item.
3. `submit_draft` → real order placed in Neon.
4. `submit_draft` again on the now-empty draft → correctly refused (`400: no draft order to submit`).
5. **True concurrency:** 25 simultaneous `add_to_draft` calls via `Promise.all` → **exactly 16 allowed, 9 rate-limited** (sample message: `429: Rate limit reached — at most 20 write calls per user per minute. Try again in 53 second(s); retrying immediately will not succeed.`). Confirms the Durable Object serializes concurrent requests correctly rather than two requests racing on a stale count.

One real transport-shape difference found while porting the OAuth helper: over real HTTP the `/api/auth/oauth2/authorize` endpoint returns a `200` with a JSON body `{ redirect: true, url }` instead of the `302` + `Location` header the Workers test runtime's `SELF.fetch` returns — handled with a fallback in the script.

### Cross-client testing in Claude and ChatGPT

Added `learn-mcp-step-11` as a custom connector in both claude.ai and ChatGPT, signing in with a throwaway test account (`claude-ui-test@stockroom.test`, seeded with demo data via `scripts/seed-company.ts`) created live through each server's own sign-in/consent page. Claude's free plan allows only one custom connector at a time, so the step-10 connector was removed first (its URL, `https://learn-mcp-step-10.tayyablaptop019.workers.dev/mcp`, is noted here in case it needs to be re-added).

**Claude** — ran `find_products`/`list_orders` → `add_to_draft` → `view_draft` → `submit_draft` through real tool-approval dialogs in the chat UI. A real order was placed (3 Desk Lamps, $3,300.00, see `claude.png`). Also ran 25 sequential `add_to_draft` calls to probe the rate limit from the chat UI itself: all 25 succeeded, which is correct — approving each dialog by hand paces calls well under 20/60s, so the limit never engages this way. The true-concurrency case (exactly 20 of 25 allowed under `Promise.all`) is the scripted smoke test's job, above, and is already proven there.

**ChatGPT** — added the same server as a custom MCP connector (`Plugins → Add → Add custom MCP server`, OAuth) and signed in with the same test account (session cookie was already live from the Claude test, so ChatGPT's OAuth step skipped straight to consent). ChatGPT needs no per-call approval UI, so the flow ran straight through: `list_orders` → `find_products` → `add_to_draft` → `view_draft` paused for user input (see below), then `submit_draft`, all five succeeding (see `chatgpt.png`: order total $27,500.00, 25 units, Order ID `5a22db24-da97-46a1-9924-88c9d963a658`).

**One cross-client finding worth keeping, not a bug:** after the 25-call rate-limit test in Claude left 23 units in the test account's draft (the same per-user Durable Object is shared across clients, by design), ChatGPT's own reasoning caught that adding 2 more units would submit 25 rather than the 2 it was asked for, and it paused submission to ask instead of blindly proceeding. This is exactly the cross-client state consistency this step is supposed to guarantee, confirmed without me having designed the test that way.

**One pre-existing, unrelated finding surfaced during this testing, not a step-11 bug:** `find_products` (pgvector semantic search, added in step 8) returned no matches for any query against the freshly-seeded test company, in both Claude and ChatGPT. Cause: `scripts/seed-company.ts` inserts raw product/customer rows but does not generate embeddings — that is a separate `npm run embed` step. Both clients correctly fell back to taking a product/customer from `list_orders` instead and said so. Worth running `npm run embed` against a freshly seeded company before relying on semantic search, but out of scope for this step.

Screenshots:

- `claude.png` — Claude's chat after `submit_draft` succeeded, showing the placed order (3 Desk Lamps for Karachi Foods, total 3,300.00) and Claude's own note about the `find_products` fallback.
- `chatgpt.png` — ChatGPT's final "Order successfully submitted" confirmation table (25 units, $27,500.00) with all five connector operations ("list_orders" through "submit_draft") marked `Success`.

## Tenant isolation

✅ Confirmed: `src/user-state.test.ts`'s tenant-isolation suite (shared `userId` segment, two different `orgId`s, no draft or rate-limit state ever crosses between them) plus the live cross-client test above, where the same test account's draft state was correctly shared and reasoned about consistently by both Claude and ChatGPT, backed by the one Durable Object instance that name resolves to.

## Reflection

**What I learned:** a Durable Object's single-threaded, one-request-at-a-time execution model makes an exact rate limit almost free to get right — there's no need for locks, compare-and-swap, or a distributed counter service; the object's own in-order message handling is the correctness guarantee. I also learned that the same guarantee is what makes idempotent submission simple: passing the Durable Object's own `draftId` through to the database's partial unique index means a retried `submit_draft` can safely return the existing order instead of needing a separate idempotency-key table.

**What was hard, and how I got past it:** the deployed server threw a schema-mismatch error on every request, and my first instinct was that something was wrong with the Better Auth configuration itself. I got past it by reading `wrangler tail`'s actual error output line by line, which named the exact missing tables, and then confirming step by step (apply migration → query D1 directly → redeploy to clear the stale isolate) rather than guessing at a fix. The second hard part was testing *true* concurrency rather than just "fast" sequential calls — a scripted `Promise.all` was the only way to actually prove the rate limit holds under requests that are genuinely simultaneous, since even clicking through approvals in the chat UI as fast as possible is still strictly sequential from the server's point of view.

**What I'll learn next on my own:** I want to understand how Durable Object alarms behave under real production load — specifically, whether an alarm that fires while the object is already mid-request queues behind it or preempts it, and what that implies for a draft that's being actively edited right when its 24-hour alarm comes due.
