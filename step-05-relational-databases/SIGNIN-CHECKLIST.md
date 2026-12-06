# Step 05 sign-in checklist

Live server: `https://learn-mcp-step-05.tayyablaptop019.workers.dev/mcp`

This is a working checklist for connecting and signing in to this step's
deployed server from each client. It isn't part of the submission — it's
here to make the manual testing repeatable. (Screenshots for the actual
submission checklist still need to be taken separately in each client, per
`README.md`'s Submission checklist.)

## claude.ai

1. Go to **Settings → Connectors → Add custom connector**.
2. Paste the MCP URL: `https://learn-mcp-step-05.tayyablaptop019.workers.dev/mcp`.
3. Claude.ai registers itself as an OAuth client via a Client ID Metadata
   Document (CIMD), not Dynamic Client Registration — our server only
   accepts CIMD or an already-registered client, so no extra setup is
   needed on our side.
4. You're redirected to this server's own `/sign-in` page (there's no
   hosted Better Auth UI). Sign up with any email/password — this creates
   a personal company (organization) for that email, with you as its admin,
   and an empty sales database for it (no categories, products, customers,
   orders or order lines yet).
5. Approve the requested scopes on the `/consent` page.
6. Back in claude.ai, the connector should show as connected. Seed your new
   company's data with `scripts/seed-company.ts` (see `NOTES.md`'s
   "Seeding a real company" section) before testing — the tools below have
   nothing to describe or report on otherwise.
7. Ask Claude to describe the sales schema, then ask a business question —
   this exercises `describe_schema` and `answer_business_question` against
   your own, per-company Neon data.

## Claude Desktop

Same flow as claude.ai: **Settings → Connectors → Add custom connector**,
same URL, same CIMD-based sign-in. Claude Desktop and claude.ai share the
same connector implementation.

## ChatGPT

1. In ChatGPT, go to **Settings → Plugins → Browse directory → Add → Add
   custom MCP server** (this requires a ChatGPT plan with developer/custom-
   connector access — "Plugins"/developer mode).
2. Enter the MCP URL: `https://learn-mcp-step-05.tayyablaptop019.workers.dev/mcp`,
   leave Authentication as OAuth, check the risk-acknowledgement box, then
   **Create as a plugin**.
3. ChatGPT identifies itself with a CIMD fetched from
   `https://chatgpt.com/oauth/client.json`. **This fetch must happen
   against the deployed Worker, not `npm run dev`** — from local dev, the
   outbound fetch to `chatgpt.com` can hit a bot-check page (HTTP 403)
   instead of the real document, so only the deployed URL works reliably
   here.
4. A "Continue to `<connector name>`" dialog appears; continuing sends you
   to this server's own `/consent` page (if you already have a session
   from signing in elsewhere) or `/sign-in` first if you don't. Sign up or
   sign in the same way as claude.ai, then approve consent.
5. **Open a brand-new chat** before testing — an already-open chat can keep
   showing a stale tool list after you add or redeploy the connector, even
   after using Plugins → ⋯ → "Refresh tools list". A new chat always sees
   the current tools.
6. Ask ChatGPT to describe the sales schema and answer a business question,
   to confirm the tools work end to end in this client too.

## Google sign-in (optional)

Only relevant once `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set — see
`.dev.vars.example` for where to create them in Google Cloud Console. Without
them, `/sign-in` just shows the email/password form and this section doesn't
apply.

1. Set the secrets: fill `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` into
   `.dev.vars` (local), or run `wrangler secret put GOOGLE_CLIENT_ID` and
   `wrangler secret put GOOGLE_CLIENT_SECRET` (deployed), then redeploy.
2. Make sure the Google OAuth client's authorized redirect URIs include
   `<BETTER_AUTH_URL>/api/auth/callback/google` for whichever base URL
   you're testing (`http://localhost:8787/...` locally,
   `https://learn-mcp-step-05.tayyablaptop019.workers.dev/...` deployed).
3. Start the connector flow the same way as above (claude.ai, Claude
   Desktop or ChatGPT → add the connector → redirected to `/sign-in`).
4. Click **Continue with Google** instead of filling in the email/password
   form. You're sent to Google's own consent screen.
5. After approving, Google redirects back to this server's own
   `/api/auth/callback/google` (Better Auth handles that route directly —
   you never see it), which then redirects you straight to `/consent` here,
   same as the email/password path.
6. Approve the requested scopes. The connector should now show as
   connected. A first-time Google sign-in creates a personal company for
   that Google account, exactly like a first email sign-up does — with the
   same empty sales database, still needing to be seeded.
7. Confirm tenancy didn't change by provider: ask Claude/ChatGPT to
   describe the schema or answer a business question — it's still scoped
   to this user's own company, regardless of whether they signed in with
   email/password or Google.

## Quick CLI smoke test (no browser)

Confirms the server's discovery metadata and auth gate are live, without
signing in anywhere:

```bash
# Unauthenticated /mcp call should be rejected with 401
curl -s -o /dev/null -w "%{http_code}\n" -X POST \
  https://learn-mcp-step-05.tayyablaptop019.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# OAuth metadata should be served under /api/auth
curl -s https://learn-mcp-step-05.tayyablaptop019.workers.dev/api/auth/.well-known/oauth-authorization-server

# Protected-resource metadata (what MCP clients look for first)
curl -s https://learn-mcp-step-05.tayyablaptop019.workers.dev/.well-known/oauth-protected-resource/mcp
```

Both metadata endpoints returned `200` and `/mcp` returned `401` without a
token when checked right after this deploy.
