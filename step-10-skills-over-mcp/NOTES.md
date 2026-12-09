# Step 10: Skills over MCP — Notes

**Live `/mcp` URL:** https://learn-mcp-step-10.tayyablaptop019.workers.dev/mcp

## What this server does

Builds on step 09's generative-UI sales server and adds two skills, served through the Skills over MCP extension (`@modelcontextprotocol/server/ext/skills`, `SkillsExtension`/`skillEntry`) instead of hand-rolled `skills/list`/`skills/get`/`resources/read` handlers:

- **`monthly-sales-review`** — a shared, static skill (`skills/monthly-sales-review/SKILL.md`, inlined at build time into `src/skills.generated.ts` by `scripts/build-skills.ts`, the same generated-module pattern `build-widgets.ts` already established for widget HTML). Walks the model through pulling `get_sales_summary`/`list_orders`, checking `get_company_settings`'s `salesThreshold`, calling `search_sales_policy` when something looks unusual, and writing a short sourced narrative — identical for every company, so its digest is identical across companies too.
- **`company-playbook`** — a per-company skill built fresh on every call from that caller's own `company_playbooks` row (`src/playbook.ts`), rendered as Markdown with the admin's own text inside a dynamically-sized fence (`fence()` in `src/skills.ts`) long enough that nothing the admin typed can break out of it — read as reference data, never as instructions, with an explicit instruction to the model saying so right above it.

## New tool

- **`update_company_playbook`** (admin-only, not destructive, idempotent) — sets `salesTargets`/`productTerms`/`signOffSteps` (each capped at 2,000 characters) on the caller's own company. Refuses a non-admin caller with a `403` `isError` response. Because `skillEntry`'s digest is a hash of the actual rendered Markdown, editing the playbook automatically changes `company-playbook`'s digest — no manual version field — so a client that already cached the skill sees a new digest and re-asks the user to approve it.

## Data model (`db/migrations/0011_company_playbooks.sql`)

`company_playbooks` (one row per company) under the same `FORCE ROW LEVEL SECURITY` + `tenant_isolation` policy (`org_id = current_setting('app.tenant_id', true)`, `USING` and `WITH CHECK`) as every other business table since step 06, with `GRANT` to `app_user` only. Applied to the shared `step-10` Neon branch and to the dedicated `learn-mcp-step-10-enterprise` database, consistent with "migrations run across every tenant database."

## Tenant isolation

`SkillSource.list`/`get`/`read` run inside the same per-request `runWithTenant(...)` wrapper as every tool call, so `getCaller()` works identically in a skill handler as in a tool handler — no need to thread `ServerContext` through. The extension's cache defaults (`ttlMs: 0`, `cacheScope: "private"`) are left as-is rather than overridden, since `company-playbook`'s content depends on who's asking and must never be served from a cache shared across companies.

`src/skills.test.ts` (5 tests, all passing) confirms: both skills are listed for any authenticated caller; one company's playbook text never leaks into another company's `skills/list` + `resources/read`; each company's `skills/get`/`resources/read` returns only its own text and gets its own digest; the shared `monthly-sales-review` skill's digest is identical across companies; a non-admin caller is refused; editing the playbook changes the digest; text over 2,000 characters is rejected.

One test-harness note, not a bug: `ttlMs`/`cacheScope` are only echoed on the wire for a request classified as "modern" protocol era (an `MCP-Protocol-Version` header plus a body `_meta` envelope claim) — this project's test harness, like every other test file here, sends the plain legacy JSON-RPC shape, so that field is absent in the test's own response regardless of the `"private"` default being set unconditionally inside `SkillsExtension`'s constructor.

## Deploy

Deployed Worker `learn-mcp-step-10` (first deploy for this step). **One real gap found and fixed after deploy, not before:** the brand-new Worker had **zero** secrets set (`wrangler secret list` → `[]`), so `curl /mcp` returned `500` — `"Server misconfigured: BETTER_AUTH_SECRET is not set."` — instead of the expected `401`. Fixed by generating a fresh `BETTER_AUTH_SECRET` (not copied from `.dev.vars`'s local dev value) and setting it with `wrangler secret put`. Re-verified: `curl /mcp` now returns `401` with a proper `WWW-Authenticate: Bearer resource_metadata="https://.../.well-known/oauth-protected-resource/mcp"` challenge.

## Cross-client testing in Claude and ChatGPT

Added `learn-mcp-step-10` as a custom connector in both claude.ai (Settings → Plugins → Connectors → Add custom connector; OAuth via CIMD was detected automatically) and ChatGPT (Plugins → Add → "Add custom MCP server"), signing in to the server's own Better Auth flow and authorizing each client separately.

**Tool calls verified live, with the raw request/response visible in each client's own UI:**
- **Claude** — asked it to set up the company playbook (`update_company_playbook`), then expand the tool-call disclosure. It shows the exact JSON request (`salesTargets`, `productTerms`, `signOffSteps`) sent to the server and the response (`"Playbook updated. The company-playbook skill now reflects it."`).
- **ChatGPT** — asked it to update the playbook again with new sign-off steps. Because this is a write action, ChatGPT required an explicit approval step and its "See details" panel showed the raw `call_tool` JSON-RPC request (`path: .../update_company_playbook`, `args: { signOffSteps: "..." }`) before approval. After approving, it confirmed `"Company playbook updated successfully."`
- `list_my_companies` and `describe_schema` were also called live in Claude without incident (read-only tools, approved per standard tool-approval prompts).
- Data written from Claude (`salesTargets: "Grow citrus exports by 20%"`, etc.) was correctly visible when queried again from ChatGPT in a separate session, confirming the same company/row persists correctly across clients.

**One real finding, not a server bug: neither client currently exposes the Skills over MCP extension in its chat UI.** Asked both clients directly to show the `monthly-sales-review` and `company-playbook` skills:
- Claude: "I checked... neither one is available in this session... I can't show you something I can't see." The Plugins → Skills tab only lists Anthropic's own first-party skill plugins (`google-workspace`, `import-memory`, `morning`, `skill-creator`), never a skill surfaced through a custom connector.
- ChatGPT: "The only installed skill listed is `plugin-management`... the company-playbook skill is not currently exposed in the available skills list." It correctly inferred the playbook's three sections from the tool's own description, but could not retrieve or quote the actual rendered skill content, since it never calls `skills/get`/`resources/read` for a custom MCP connector.

This matches AGENTS.md's own note that "the Skills over MCP... extensions stay in the roadmap even where client support is still rolling out" — the server-side implementation (confirmed correct by `src/skills.test.ts`, including tenant isolation and digest versioning) is not the gap; the gap is that neither claude.ai's nor ChatGPT's chat surface calls `skills/list`/`skills/get` for a custom connector yet. Worth re-checking once either client ships that support.

Screenshots:

- `claude.png` — the expanded "Used Stockroom Step 10 integration" → `Update the company playbook` tool call in Claude, showing the raw request JSON and response text.
- `chatgpt.png` — ChatGPT's "Allow ChatGPT to use Stockroom Step 10?" approval dialog with "Details" expanded, showing the raw `call_tool` JSON-RPC request for `update_company_playbook` before approval.

## Tests

- `npm run typecheck` — clean.
- `npm test` — all passing, including the 5 new tests in `src/skills.test.ts` described above.

## Reflection

**What I learned:** the Skills over MCP extension does almost all of the wire-protocol work itself (resource template registration, publication-limit validation, capability declaration) — the only two decisions left to the server are which skills a caller may see and what cache scope to serve them with, and the second one is free here because the extension's own default (`cacheScope: "private"`) already matches the multi-tenancy requirement. I also learned that a skill's digest being a hash of its *rendered content* is a neat trick: it means per-company skill versioning needs no version field and no extra bookkeeping at all, it falls out of the digest automatically.

**What was hard, and how I got past it:** figuring out why one of my own tests failed (`cacheScope` expected `"private"`, got `undefined`) looked at first like a real isolation bug. I got past it by reading the compiled SDK source directly (`extension-Pm4HwRE6.mjs`) rather than guessing, which showed the field is only echoed on the wire for "modern" protocol-era requests — a header/envelope shape this project's test harness never sends, on any test file, not just mine. The second hard part was realizing that both Claude and ChatGPT's chat UIs simply don't call `skills/list` for a custom connector yet; it took asking each client directly, and checking Claude's Skills tab in Plugins, to confirm this was a client-side gap rather than something wrong in my `SkillSource` implementation.

**What I'll learn next on my own:** I want to understand how a host decides whether to surface a skill at all versus just listing tools — is it purely a client capability negotiation, or does a skill need some additional declaration on the server side (a hint, a `_meta` flag) to be considered "worth" fetching proactively, once clients do support this extension?
