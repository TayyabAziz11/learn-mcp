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

## Input validation

Both tools trim leading/trailing whitespace before checking length, so a whitespace-only input is rejected the same as an empty one, and both have a 100-character maximum (Zod 4's `.trim().min(1, "...").max(100, "...")`), with a clear, named error message rather than a generic schema-mismatch string.

## How to test it

- **MCP Inspector:** `npx @modelcontextprotocol/inspector`, then add a server with transport "streamable-http" and URL `http://127.0.0.1:8787/mcp` (when running locally) or the live URL above.
- **Automated tests:** `npm test` runs 11 Vitest tests (using `@cloudflare/vitest-plugin`):
  - the original 20-concurrent-calls isolation test, proving the server keeps no state between requests;
  - `greet`: rejects an empty name, rejects a whitespace-only name, rejects a name over 100 characters, accepts a name exactly at the 100-character limit, trims surrounding whitespace from a valid name, and rejects a `tools/call` with no `arguments` object at all;
  - `get_time`: defaults to UTC with no timezone given, returns a clear `isError` result for an invalid IANA timezone name, rejects a whitespace-only timezone, and formats a valid IANA timezone correctly.
- **Typecheck:** `npm run typecheck` (runs `wrangler types && tsc`).
- **Verified against the deployed endpoint with `curl`** (same JSON-RPC body the MCP Inspector and real clients send), after redeploying with the validation changes above:
  - `tools/list` on the live URL shows both schemas now carry `"maxLength":100` alongside the existing `"minLength":1`.
  - An empty `name` returns `{"isError":true, ...}` with the message `Input validation error: Invalid arguments for tool greet: name: name cannot be empty or whitespace-only`.
  - A whitespace-only `name` (`"   "`, sent via a request body file to rule out any shell-quoting issue) returns the same rejection — confirming `.trim()` really runs on the live Worker, not only in the local test suite.
  - An invalid timezone (`"Not/Real"`) returns `{"isError":true, "content":[{"text":"\"Not/Real\" is not a recognized IANA timezone name."}]}` rather than throwing.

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

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 A, 6 C, 7 B, 8 D, 9 B, 10 C (10/10, answered without AI, before opening the answer key)

## Reflection

- **What I learned:** I learned how a remote MCP server actually works end to end: writing tools with Zod schemas, serving them over Streamable HTTP at `/mcp` using Cloudflare's stateless `createMcpHandler`, and why the 2026-07-28 spec dropped session state entirely — any copy of the Worker has to be able to answer any request on its own. Seeing the same two tools work identically in the MCP Inspector, in Claude, and in ChatGPT made it clear that one deployed server really does serve every client.
- **What was hard, and how I got past it:** Getting the server deployed was the hardest part — my Cloudflare account didn't have a `workers.dev` subdomain registered yet, so the first `wrangler deploy` failed. I registered one from the Cloudflare dashboard and then the deploy went through. Logging into ChatGPT's connector menu was also confusing at first because the feature is now called "Plugins" instead of "developer mode", so I had to check OpenAI's current docs instead of trusting the older name.
- **What I'll learn next on my own:** I want to understand the factory-per-request pattern (`createMcpHandler`'s factory function) in more depth before step 4 adds auth, since authenticated requests will need per-request context without ever leaking between users. I'll also read more about Streamable HTTP versus the older SSE transport.
