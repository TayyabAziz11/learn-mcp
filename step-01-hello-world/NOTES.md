# Step 01: Hello World — Notes

**Live `/mcp` URL:** https://learn-mcp-step-01.tayyablaptop019.workers.dev/mcp

## What this server does

A minimal remote MCP server with two tools:

- `greet(name)` — returns a friendly greeting
- `get_time(timezone?)` — returns the current date/time, optionally in a given IANA timezone (defaults to UTC)

Served over Streamable HTTP at `/mcp`, using Cloudflare's stateless `createMcpHandler` (from `agents/mcp/server`) and MCP SDK v2 (`@modelcontextprotocol/server`). No auth yet (that's step 4).

## How to run it

```bash
npm install
npm run dev        # starts the Worker locally with wrangler dev (http://127.0.0.1:8787/mcp)
```

## How to test it

- **MCP Inspector:** `npx @modelcontextprotocol/inspector`, then add a server with transport "streamable-http" and URL `http://127.0.0.1:8787/mcp` (when running locally) or the live URL above.
- **Automated test:** `npm test` runs a Vitest test (using `@cloudflare/vitest-plugin`) that sends 20 concurrent `greet` calls with different names and checks each response is isolated to its own name — proof the server keeps no state between requests.
- **Typecheck:** `npm run typecheck` (runs `wrangler types && tsc`).

## How to deploy it

```bash
npx wrangler login      # one-time Cloudflare OAuth login
npx wrangler deploy     # publishes to <worker-name>.<your-subdomain>.workers.dev
```

Requires a `workers.dev` subdomain registered on the Cloudflare account first (one-time, done from the dashboard under Workers & Pages).

## Why the factory pattern matters (stateless servers)

`createMcpHandler` is created once, at module scope, when the Worker starts — but it takes a *factory function* that builds a brand-new `McpServer` and registers fresh tools on **every single request**. Nothing request-specific is ever kept at module scope. This matters because the 2026-07-28 MCP spec removed protocol sessions entirely: any copy of the Worker, anywhere on Cloudflare's network, must be able to answer any request on its own, like an ordinary stateless web service behind a load balancer. The Vitest test above proves this holds under 20 concurrent requests.

## Tested in

- ✅ Claude (claude.ai) — custom connector, `greet` tool called successfully (`claude.png`)
- ✅ ChatGPT (Plugins / custom MCP server) — `greet` tool called successfully (`chatgpt.png`)

## Reflection

- **What I learned:** I learned how a remote MCP server actually works end to end: writing tools with Zod schemas, serving them over Streamable HTTP at `/mcp` using Cloudflare's stateless `createMcpHandler`, and why the 2026-07-28 spec dropped session state entirely — any copy of the Worker has to be able to answer any request on its own. Seeing the same two tools work identically in the MCP Inspector, in Claude, and in ChatGPT made it clear that one deployed server really does serve every client.
- **What was hard, and how I got past it:** Getting the server deployed was the hardest part — my Cloudflare account didn't have a `workers.dev` subdomain registered yet, so the first `wrangler deploy` failed. I registered one from the Cloudflare dashboard and then the deploy went through. Logging into ChatGPT's connector menu was also confusing at first because the feature is now called "Plugins" instead of "developer mode", so I had to check OpenAI's current docs instead of trusting the older name.
- **What I'll learn next on my own:** I want to understand the factory-per-request pattern (`createMcpHandler`'s factory function) in more depth before step 4 adds auth, since authenticated requests will need per-request context without ever leaking between users. I'll also read more about Streamable HTTP versus the older SSE transport.
