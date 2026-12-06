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

## Reflection

> **Note (remove before submitting):** this is an AI-drafted first pass based on what actually happened while building this step, meant as a starting point — not a finished answer. Rewrite it in your own words before you commit; see [take-charge-of-your-own-learning.md](../docs/take-charge-of-your-own-learning.md).

- **What I learned:** The biggest shift this step was realizing that "who is the caller" has to be answered the same way everywhere — from a verified token claim, never from anything a tool argument or a cached value says — and then re-checked on every request, not just at sign-in. Building `list_company_members`'s admin check and the per-user KV prefix (`org:<orgId>:user:<userId>:note:<id>`) side by side made it obvious these are the same pattern applied twice: identity and authority are re-derived fresh each call, nothing is trusted just because it was true a moment ago. The membership-removal test (remove a row mid-session, confirm the *next* call fails, not the one already running) made that concrete instead of theoretical.
- **What was hard, and how I got past it:** The test suite failed with a confusing 403 on literally the first authenticated call after signing up a fresh test user — nothing about the OAuth flow looked wrong, since the exact same flow worked by hand against the real dev server. I eventually traced it to something invisible: the Workers test runtime's `SELF.fetch` doesn't set a `Host` header the way a real HTTP request does, and the MCP SDK's own DNS-rebinding protection refuses any request with no `Host` header at all. Finding that took reading the SDK's compiled source for the literal error string, since nothing in my own code produced it. The fix was one line per request (setting `Host` explicitly), but finding it meant not trusting my first assumption (that the bug was in my auth logic) and instead treating "where does this error string even come from" as the actual question.
- **What I'll learn next on my own:** The security review surfaced two issues I wouldn't have caught just from the code working correctly in the happy path — an XSS in how a query string gets embedded into an inline `<script>` tag, and a hardcoded fallback secret that only mattered if a real deployment were ever misconfigured. Both were "the code runs fine, but an adversarial input or a missing env var breaks the assumption" issues, not functional bugs. I want to get better at reading my own code that way by default — asking "what's the worst input this could receive" before I ship it — rather than only finding these issues when a step explicitly asks for a security review.
