# Step 04: Auth — Notes

**Live `/mcp` URL:** https://learn-mcp-step-04.tayyablaptop019.workers.dev/mcp

## What this server does

Builds on step 03's notes toolset (`list_notes`, `get_note`, `create_note`, `delete_note`, plus the `note://{id}` resource and `summarize_notes` prompt) and adds real sign-in:

- **Better Auth**, backed by its own Cloudflare D1 database (`learn-mcp-step-04-auth`), configured as this server's OAuth 2.1 authorization server.
- **`mcp()` plugin** (`@better-auth/mcp`) — binds every issued access token to this server's exact `/mcp` resource, and embeds the signed-in user's organization id as a custom `orgId` claim, so `/mcp` never has to trust a client-supplied company.
- **`jwt()` plugin** — access tokens are signed JWTs, so `requireMcpAuth` can verify them locally against the JWKS (signature, issuer, audience, expiry) with no database round trip per request.
- **`cimd()` plugin** (`@better-auth/cimd`) — Client ID Metadata Documents, the spec's preferred client-registration method, with a hand-written Workers-safe fetch transport (`src/cimd-transport.ts`, since CIMD's own Node transport doesn't run on Workers).
- **`organization()` plugin** — every user belongs to exactly one company (a tenant), with a role of `member` or `admin`. A first sign-in creates the user's own personal company (`databaseHooks.user.create.after`); users can't create further organizations themselves.
- **Application-served `/sign-in` and `/consent` pages** (`src/pages.ts`) — Better Auth's OAuth provider has no hosted UI for either, so this server supplies its own plain HTML pages that resume the signed, carried-forward `/oauth2/authorize` query once the user has a session, and post the consent decision back.

## The one rule everything else follows

**No tool, resource or prompt ever takes a company or user ID as input.** The company and user come only from the verified access token's claims (`claims.sub`, `claims.orgId`); the caller's **role** is deliberately left out of the token and is re-read from the `member` table on *every single `/mcp` request* (`src/index.ts`'s `requireMcpAuth` wrapper), never cached. That's what makes a demotion or a removal take effect on the very next call instead of waiting for the token to expire — and it's exactly what the `"re-checks membership on every call"` test in `src/index.test.ts` proves, by removing a membership row mid-session and checking the *next* call gets a `403`, not the one already in flight.

## Per-user notes

Every Workers KV key for a note is now `org:<orgId>:user:<userId>:note:<id>`, built by `userNoteKey()`/`userNoteKeyPrefix()` in `src/index.ts` from the caller context, not from anything the client sends. `list_notes` only ever lists that prefix. This means one user — even a company's own admin — can never see, read or delete another user's notes: not by listing, not by guessing an id, since the KV key for someone else's note simply doesn't exist from this user's perspective.

## The one admin-only tool

`list_company_members` looks up every member of the caller's own company from D1 and returns it, but only when `getCaller().role === "admin"`. A non-admin gets a clear, recoverable `{ isError: true, content: [...] }` result naming the required role — not a thrown exception — per AGENTS.md's "clear, recoverable errors, not opaque throws" rule.

## Security review (Prompt 8)

Reviewed token validation, redirect URIs, secret handling and CORS. Two real issues found and fixed:

1. **XSS in `/sign-in` and `/consent` (`src/pages.ts`).** Both are plain, publicly reachable `GET` routes — anyone can load them directly with any query string, not only via a Better Auth redirect. Each page embeds that query string into an inline `<script>` block using plain `JSON.stringify`, which does not escape `/`. A query string containing the literal text `</script>` would close the script tag early and let arbitrary markup or script run. Fixed with a `jsonForScript()` helper that escapes `<` to `<` before embedding, closing the breakout while keeping the JSON valid.
2. **A predictable fallback signing secret (`src/auth.ts`).** `secret` fell back to a fixed, source-visible placeholder string whenever `BETTER_AUTH_SECRET` was unset — fine for Better Auth's CLI schema generation (which never signs anything), but if that env var were ever missing in a real deployment, anyone who'd read this file could forge sessions and tokens. Changed the fallback to a fresh `crypto.randomUUID()` per process: CLI generation still works, and a misconfigured deployment now fails *safe* (nothing verifies) instead of failing *open*.

Also added `src/cimd-transport.test.ts` (8 tests), since the CIMD fetch transport is hand-written for Workers and is the one place this server does its own redirect/hostname filtering: it checks all five redirect statuses (301/302/303/307/308) are refused, that 304 Not Modified passes through (Better Auth's CIMD plugin revalidates a cached document with `If-None-Match` and needs the 304 to reach it), that non-HTTPS URLs are refused without even calling `fetch`, and that private/special-use hostnames (`localhost`, loopback, link-local/cloud-metadata, RFC1918 ranges) are refused the same way.

Redirect-URI validation and CORS are otherwise left to Better Auth itself: no `trustedOrigins` override is set, so it trusts only `baseURL`, and its own OAuth client validation already refuses non-HTTPS redirect URIs on any non-loopback host (confirmed by hand while building the test helper — an `http://localhost` redirect URI is only accepted for an `application_type: "native"` client, never `"web"`).

## How to run it

```bash
npm install
npm run dev        # starts the Worker locally with wrangler dev
```

## How to test it

- **Automated tests:** `npm test` runs 26 Vitest tests across two files — `src/index.test.ts` (notes tools, resources, the `summarize_notes` prompt, and tenant isolation/role checks, each driving a real sign-up → `/oauth2/authorize` → `/consent` → token-exchange flow through this Worker's own endpoints via `src/test-auth-helpers.ts`, not mocked) and `src/cimd-transport.test.ts` (the redirect/hostname filtering above).
- **Typecheck:** `npm run typecheck`.
- **Manual sign-in checklist:** see [SIGNIN-CHECKLIST.md](./SIGNIN-CHECKLIST.md) for the exact steps and a curl-based smoke test for claude.ai, Claude Desktop and ChatGPT.

## How to deploy it

```bash
npx wrangler secret put BETTER_AUTH_SECRET   # once, before the first deploy
npx wrangler deploy
npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote
```

Uses its own D1 database (`learn-mcp-step-04-auth`) and KV namespace, separate from steps 1–3's resources, so earlier steps keep working while they're graded.

## Tested in

**Claude (claude.ai):**

- Added `learn-mcp-step-04` as a custom connector (**Settings → Connectors → Add custom connector**), URL `https://learn-mcp-step-04.tayyablaptop019.workers.dev/mcp`. claude.ai auto-detected OAuth with CIMD ("Claude's OAuth client (CIMD)") with no manual client registration needed.
- Clicking to connect sent me to this server's own `/sign-in` page (`Sign in to Stockroom`); created a test account there, then approved the consent screen (`Client https://claude.ai/oauth/mcp-oauth-client-metadata is requesting: openid, profile, email, offline_access`). Claude.ai reported "Connected to learn-mcp-step-04."
- Asked Claude to create a note for "Lahore Traders" and list notes, in one message. `create_note` succeeded immediately, but the first `list_notes` right after came back empty. Asking Claude to call `list_notes` again a few seconds later returned the note correctly. This is expected Workers KV behavior (KV is eventually consistent — a write can take a few seconds to become visible to a `list`/`get` elsewhere), not a bug in the per-user scoping; Claude's own response reasoned through the same two hypotheses (KV propagation vs. a scoping bug) and reached the right conclusion once asked to retry.
- Screenshot: `claude.png` (shows the final correct `list_notes` result).

**ChatGPT (custom connector):**

- Added it as a custom MCP server from **Plugins → Add → Add custom MCP server**, same URL, Authentication: OAuth. Tested against the **deployed** URL, not local dev, per this step's tip about `https://chatgpt.com/oauth/client.json` hitting a bot-check page from `npm run dev`.
- The consent screen correctly showed `Client https://chatgpt.com/oauth/client.json is requesting: openid, email, offline_access, profile` — confirming ChatGPT's CIMD fetch succeeded against the live Worker. It reused the same browser session as the claude.ai test above, so it went straight to consent with no second sign-up.
- In a new chat, `@learn-mcp-step-04 create a note for customer "Karachi Traders" saying "Interested in a bulk order." then list my notes.` → `create_note` and `list_notes` both succeeded in a single turn ("Worked for 10s"), returning both the new note and the earlier "Lahore Traders" note from the claude.ai test — correctly the same account's notes, visible identically from both clients.
- Screenshot: `chatgpt.png`.

**Project defence recording:** not yet recorded — add the link here once done (first milestone, due after this step; see `SUBMITTING.md`).

## Security fix: a deploy-blocking bug found in step 8, fixed back here

Found while testing step 8 live in Claude and ChatGPT: `auth.ts`'s `const secret = env.BETTER_AUTH_SECRET || crypto.randomUUID()` fails every real deploy with Cloudflare error 10021 ("Disallowed operation called within global scope... generating random values are not allowed within global scope") — `betterAuth({...})` is built once at module scope, so `secret` has to be ready before any request runs, and the Workers runtime's startup validation evaluates that module-scope code without secrets necessarily bound. Setting `BETTER_AUTH_SECRET` does **not** fix it; the random call itself is what's rejected, regardless of configuration.

Fixed by replacing the random fallback with a fixed, named placeholder (`MISSING_BETTER_AUTH_SECRET`, exported from `auth.ts`) — generating no value, so there's nothing for the runtime to object to — and adding a check at the top of `index.ts`'s `fetch` handler that returns a `500` on every request while that placeholder is still in place, rather than ever signing anything with it. This keeps the original intent (a missing secret must fail *safe*, not fail *open*) while moving the decision to request time, where it's safe to branch on it. Re-typechecked and re-ran the full test suite after the fix — no regressions. Redeployed; `curl /mcp` returns `401` as expected (not the `500` the unfixed version would now correctly surface if the secret were ever missing).

## Practice questions

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A (10/10, answered without AI, before opening the answer key)

## Reflection

- **What I learned:** The core idea tying this whole step together is that "who is calling" must always resolve the same way — from a verified token claim, never a tool argument or a cached value — and get re-checked on every call. Adding optional Google sign-in made this click even harder: the server has to treat two completely different sign-in methods (email/password and Google OAuth) as interchangeable once a session exists, because tenancy, role and the `/consent` resume logic don't care which one got you there. Testing it live from claude.ai — disconnecting, clearing the session, connecting fresh, going through Google's real consent screen, then doing the same with a brand-new email account — proved both paths produce an identical, correctly isolated result.
- **What was hard, and how I got past it:** Reproducing a *real* end-to-end sign-in from claude.ai turned out to be trickier than testing the server in isolation. The first retry skipped straight past `/sign-in` to `/consent`, because the browser still held a Better Auth session cookie from an earlier test — the OAuth flow only re-prompts for sign-in when there's no session at all. I had to explicitly sign out (`POST /api/auth/sign-out`) before each retry to actually exercise the sign-in page instead of assuming a stale session proved anything. Separately, a `list_notes` call right after `create_note` came back empty once — that looked like a tenancy bug at first, but retrying a few seconds later returned the note correctly, which pointed to Workers KV's eventual consistency rather than a scoping problem.
- **What I'll learn next on my own:** I want to get more comfortable telling apart "the session/cache is stale" from "the code is actually wrong" faster — both looked like real bugs until I checked for a stale cookie or KV's read-after-write lag. I'd also like to look at what it would take to add a real identity provider (SSO) for an enterprise company, since Google sign-in showed me how cleanly a second sign-in method slots in once the tenant/role logic doesn't care how someone got signed in.
