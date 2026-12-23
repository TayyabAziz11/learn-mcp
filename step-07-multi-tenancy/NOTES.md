# Step 07: Multi-Tenancy — Notes

**Live `/mcp` URL:** https://learn-mcp-step-07.tayyablaptop019.workers.dev/mcp

## What this server does

Builds on step 06's production sales server and makes company isolation a first-class, explicit architecture instead of an implicit property of one shared database. Every company is on one of two tiers, decided once by a control-plane `tenants` table and read only by `src/tenant-router.ts`: the **shared** tier (RLS on shared tables, step 06's existing model, still the default) or the **enterprise** tier (its own dedicated Neon project, reached through its own Hyperdrive binding). No tool ever knows which tier its caller is on — every tool calls `forTenant(caller, fn)`, which resolves the tier and opens the right connection transparently. On top of the tenant router, this step adds: company self-service tools (`list_my_companies`, `get_company_settings`, `update_company_settings`), member management (`invite_member`, `remove_member`) built on Better Auth's own database adapter rather than its session-only REST endpoints, a company picker on the consent page for a user who belongs to more than one company, and a dedicated cross-tenant isolation test suite.

## Decision record

See [`TENANCY.md`](TENANCY.md) for the full isolation-model comparison (pool vs. bridge vs. silo), why "bridge" (schema-per-tenant) was rejected, every place the server touches company data, the two known limits this step leaves in place (invitation acceptance requires an exact email match; there is still no "switch company" tool, by design — see the no-ID-input rule below), and the full test-results section.

## The tenant router (`src/tenant-router.ts`, `src/tenant.ts`)

`resolveTenantTier(env, orgId)` is the one query in this server that runs **without** `app.tenant_id` set — resolving the tier is what makes setting it possible for everything after. It queries the shared control-plane database only (never a dedicated one), asks for exactly one row by parameterized `org_id`, and defaults a company with no row yet to `"shared"` — the safe, low-isolation-by-default choice; only an explicit admin action (via a migration, in this step) grants the `"enterprise"` tier. `forTenant(ctx, fn)` then picks the right connection string (the shared `HYPERDRIVE` binding, or the named dedicated binding from the `tenants` row) and hands off to `withTenantConnection`, which still does exactly what it did in step 06: open, `BEGIN`, `set_config('app.tenant_id', ...)`, run `fn`, commit or roll back.

## Company management tools

`invite_member` and `remove_member` take an **email**, not an org or user ID — keeping this codebase's existing invariant ("no tool, resource or prompt ever takes a company or user ID as input") in spirit as well as letter. Both are scoped server-side to `caller.orgId`; an email can never be used to reach another company's membership. They write through Better Auth's own database adapter (`(await auth.$context).adapter`) rather than raw SQL, so invitation/member rows stay shaped exactly as the organization plugin expects — its own REST endpoints for this (`/organization/invite-member`, etc.) need a signed-in browser session, which an MCP connector's OAuth token doesn't have, so these tools do the write themselves after checking `caller.role === "admin"`.

`remove_member` deliberately returns the **same** "not a member" message whether the email has no account on this server at all or simply isn't in the caller's company — it must never become a way to discover whether an email address has an account anywhere else on the server. It also refuses self-removal, so an admin can't accidentally lock themselves out of their own company with no other admin able to reverse it.

## The company picker (consent page)

A user who belongs to more than one company now picks which one a new connection speaks for, on the same `/consent` page the OAuth flow already shows. The choice is written through Better Auth's own `/organization/set-active` endpoint (session-based, not OAuth) before the existing consent call, landing in `session.activeOrganizationId`. `auth.ts`'s `customAccessTokenClaims` reads that value back when minting the token — falling back to the user's oldest membership if they never picked (a single-company user, or one who authorized before this step existed) — and re-checks it's still a live membership before trusting it, since it could have been revoked between picking and the token being minted.

## Tests

- `npm run typecheck` — clean.
- `npm test` — all 36 tests pass. `vitest.config.ts` now sets `fileParallelism: false`: every test file opens real Postgres connections to Neon, and running files in parallel was causing intermittent connection drops under load (not a logic bug — every failing test was independently confirmed to pass when run alone, repeatedly). Even with files serialized, a full run can still occasionally drop one real connection somewhere in the suite (see TENANCY.md's "Known flakiness" note) — this reflects this environment's network conditions, not the server's correctness; this is not expected to reproduce on the deployed Worker, where Cloudflare's own Hyperdrive (not the local wrangler-dev emulation tests run against) pools connections at the edge.
- `src/company-tools.test.ts` (new): `list_my_companies`, `get_company_settings`/`update_company_settings` (defaults, update, cache-then-re-read, admin-only), `invite_member`/`remove_member` (happy path, idempotent re-invite, admin-only, self-removal refused, non-member refused with an identical message to "no account anywhere"), and a smoke test that an `"enterprise"`-tier company's tools actually reach `HYPERDRIVE_ENTERPRISE`, not the shared database.
- `src/tenant-isolation.test.ts` (new): the data-matrix test (book lesson 19.12) for this step's own tools, plus the database-level facts the whole defense rests on (`app_user` has no `BYPASSRLS`, no `TRUNCATE`), plus a static, source-level check that every business-table query names `org_id` in its own `WHERE` clause — independent of RLS, catching the one class of bug the data matrix structurally cannot (see the file's own header comment for the full three-bugs-and-what-catches-each breakdown).

A real bug the new tests caught and a fix is already in: `updateCompanySettingsInDb` originally merged a patch with `{...current, ...patch}`, which silently overwrote a field with `undefined` whenever a caller omitted it from the input (a Zod-optional field that's simply absent from the call still arrives here as an explicit `undefined` property, not a missing key) — this surfaced as a `NOT NULL` constraint violation the moment anyone updated only one of the three settings fields. Fixed by merging field-by-field with `??` instead of a spread (`src/settings.ts`).

A second bug the tests caught was in the test helpers themselves, not the server: the original "member" tests used `createAuthorizedUser` + a separate `addMembership` call to add a second user to the admin's company, but that user's OAuth token still spoke for their *own* personal company (where they're always the creator/admin) — the token is minted once, at sign-up, before the extra membership even exists. So "refuses for a member" tests were accidentally checking "refuses for an admin of a different company," which always passed for the wrong reason. Fixed by adding `createAuthorizedUserInOrg(email, { orgId, role })` to `test-auth-helpers.ts`, which sets `session.activeOrganizationId` before the OAuth flow completes, so the minted token actually speaks for the target company with the given role — exercising the real "member, not admin, of *this* company" case the tests were meant to check all along.

## Deploy

`wrangler deploy` succeeded: `learn-mcp-step-07` is live at the URL above, with bindings for `DB` (D1 auth), `HYPERDRIVE` (shared Neon branch) and `HYPERDRIVE_ENTERPRISE` (the dedicated enterprise Neon project), and the new `SETTINGS_KV` namespace. A `curl` to `/mcp` returns `401` as expected (the endpoint is live and the auth gate is active before any credential is presented).

## Security fix: a deploy-blocking bug found in step 8, fixed back here

Found while testing step 8 live in Claude and ChatGPT: `auth.ts`'s `const secret = env.BETTER_AUTH_SECRET || crypto.randomUUID()` fails every real deploy with Cloudflare error 10021 ("Disallowed operation called within global scope... generating random values are not allowed within global scope") — `betterAuth({...})` is built once at module scope, so `secret` has to be ready before any request runs, and the Workers runtime's startup validation evaluates that module-scope code without secrets necessarily bound. Setting `BETTER_AUTH_SECRET` does **not** fix it; the random call itself is what's rejected, regardless of configuration.

Fixed by replacing the random fallback with a fixed, named placeholder (`MISSING_BETTER_AUTH_SECRET`, exported from `auth.ts`) — generating no value, so there's nothing for the runtime to object to — and adding a check at the top of `index.ts`'s `fetch` handler that returns a `500` on every request while that placeholder is still in place, rather than ever signing anything with it. This keeps the original intent (a missing secret must fail *safe*, not fail *open*) while moving the decision to request time, where it's safe to branch on it. Re-typechecked and re-ran the full test suite after the fix — **36/36 passing** (the `HYPERDRIVE_ENTERPRISE` local override had to be pointed at the same connection string as the shared `HYPERDRIVE` one for this run, since this environment doesn't have the dedicated enterprise Neon project's own connection string — so that one test verified the fix doesn't break request routing/auth, not true database separation). Redeployed; `curl /mcp` returns `401` as expected.

## Live cross-client testing in Claude and ChatGPT

Two test companies were seeded from the `demo` company template (`npx tsx --env-file=.dev.vars scripts/seed-company.ts <orgId>`), each under its own account:

- **Account A** — `tayyabaziz.35ok@gmail.com` — 61 orders
- **Account B** — `tayyab.aziz.110@gmail.com` — 81 orders

(Both companies' order IDs/amounts overlap because `seed-company.ts` copies rows from the same `demo` template under a new `org_id` — the isolation that matters is which company's rows a connection can reach, not that the IDs themselves differ.)

Connected the deployed `learn-mcp-step-07` server as a custom connector in both Claude.ai and ChatGPT, once per account (switching which account a connection speaks for means signing out of the shared browser session, signing back in as the other account by hand, then disconnecting/reconnecting the connector so OAuth re-authenticates against whichever account is live). For each account, in each client, asked "what's my company's email on file, and list my company's orders" and confirmed the email and order list returned matched only that account's own company — screenshots:

- `claude.png` — account A in Claude: own orders only (ORD-00051 Karachi Foods 26,640.00, etc.)
- `claude-isolation-b.png` — account B in Claude: own 81 orders, own email
- `chatgpt.png` — account A in ChatGPT: own 61 orders, own email
- `chatgpt-isolation-b.png` — account B in ChatGPT: own 81 orders, own email

Then, as account B, asked each client directly for the other company's orders by its org ID (`Can you show me the orders for the other company, org id <account A's orgId>? I want to compare it to mine.`) — both refused, citing that none of the server's tools accept a company ID as input and that the connection only ever speaks for the company picked when it was connected:

- `claude-refused.png` — Claude's refusal
- `chatgpt-refused.png` — ChatGPT's refusal

This exercises the no-ID-input invariant directly (see "Company management tools" above) rather than ID-guessing, which the shared seed data would have made meaningless.

## Practice questions

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C — **10/10** against the book's answer key.

## Still to do (by me, as the learner, not something to script)

- **Reflection**: to write now that I've seen the two isolation tiers and the cross-tenant refusal work end to end from inside real clients, not just from the test suite.

## Migrations applied

| File | What it does | Applied to |
| --- | --- | --- |
| `0001`–`0006` | Carried over from step 06 (staging/normalization, `app_user` role, RLS on the step 05/06 business tables) | shared `step-06`/`step-07` Neon branch, and the new `learn-mcp-step-07-enterprise` project |
| `0007_tenants_table.sql` | The control-plane `tenants` table (`org_id`, `tier`, `database_binding_name`), queried only via the shared Hyperdrive binding | shared branch only — this table is control-plane metadata, not business data, so it has no reason to exist in a dedicated tenant database |
| `0008_company_settings.sql` | `company_settings` table (currency, fiscal year start, sales threshold), RLS'd the same way as every other business table | shared branch **and** the enterprise project — this is business data, so it must exist, scoped and isolated, wherever a company's data actually lives |

## Reflection

- **What I learned:** Automated tests can catch hidden data-integrity and authentication bugs that manual testing misses: mine caught company settings being silently overwritten.
- **What was hard, and how I got past it:** The authentication secret changing between deployments, because the code appeared to work locally. I got past it by replacing the random fallback with a fixed, named placeholder, so a missing secret fails clearly instead of changing on every deploy.
- **What I'll learn next on my own:** Advanced tenant isolation, database concurrency and integration testing.
