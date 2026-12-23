# Step 09: Generative UI / MCP Apps — Notes

**Live `/mcp` URL:** https://learn-mcp-step-09.tayyablaptop019.workers.dev/mcp

## What this server does

Builds on step 08's semantic-search sales server and adds three **interactive UI widgets** (MCP Apps, `@modelcontextprotocol/ext-apps`) to three of its existing tools, so a result that was previously plain text/JSON now also renders as a React component inline in the chat, in both Claude and ChatGPT. The widget layer is additive: every tool still returns the same `content`/`structuredContent` shape it always did, so a host without the apps surface still works, just without the widget.

## Widgets added

| Tool | Widget | Resource URI |
| --- | --- | --- |
| `list_orders` | `OrdersTable` — a paginated table; "Load more" calls `list_orders` again itself via `app.callServerTool`, passing the previous `nextCursor`, without waiting on a new model turn | `ui://widgets/orders-table.html` |
| `get_sales_summary` | `SalesChart` — a CSS horizontal bar chart (no charting library, since this is one series) grouped by month/product/customer | `ui://widgets/sales-chart.html` |
| `create_order` | `OrderForm` — shows the receipt for the order the model just placed, then lets the user adjust quantities and place another order for the same customer/products directly, again via `app.callServerTool` | `ui://widgets/order-form.html` |

Each tool keeps its existing Zod input/output schema and handler unchanged; the only server-side change was switching `server.registerTool` to `registerAppTool` and adding `_meta: { ui: { resourceUri: ... } }` (`src/index.ts`), plus a new `registerWidgets(server)` call (`src/widgets.ts`) that serves the three `ui://` resources.

## Build pipeline (`scripts/build-widgets.ts`, `npm run build:widgets`)

Each widget is a self-contained React entry (`widgets/<name>/index.tsx`) bundled by esbuild into a single minified IIFE, then inlined into its `index.html` shell alongside the real `@modelcontextprotocol/ext-apps/app-with-deps` bundle (rewritten from its `export{...}` tail into a `globalThis.ExtApps={...}` assignment, per the `build-mcp-app` skill's pattern — the iframe sandbox's CSP blocks fetching the apps-SDK script from a CDN, so it has to be inlined at build time). The three finished HTML strings are written to a generated module, `src/widgets.generated.ts`, which `src/widgets.ts` imports directly — chosen over a raw-file import because this project's `tsconfig.json`/Wrangler bundling didn't need a new loader rule this way, and the generated file is git-ignored and rebuilt by `predev`/`pretest`/`predeploy` (wired as npm lifecycle scripts, so `npm run dev`, `npm test` and `npm run deploy` always see fresh widget HTML without a separate manual step).

Each widget follows host theming (`app.getHostContext()?.theme` plus `app.onhostcontextchanged`, toggling a `.dark` class read by `widgets/shared/theme.css`'s CSS custom properties) and sets `autoResize: true` so the iframe's height tracks its content.

## Tests

- `npm run typecheck` — clean.
- `npm test` — **5 test files, 39 tests, all passing** (`pretest` rebuilds the widgets first, so a stale/missing `widgets.generated.ts` would fail the run, not just an eyeball check). No dedicated widget-rendering tests were added — React component behavior inside the iframe isn't something Vitest-in-Workers exercises; this step's widgets are verified visually in a real client instead, as the `build-mcp-app` skill recommends (CSP violations and layout bugs show up in the iframe's own devtools, not in a unit test).

## Deploy

`wrangler deploy` succeeded: `learn-mcp-step-09` is live at the URL above, with bindings for `SETTINGS_KV`, `DB` (D1 auth), `HYPERDRIVE`/`HYPERDRIVE_ENTERPRISE` (shared and dedicated Neon) and `AI` (Workers AI) — same resource set as step 08, on its own Worker, KV namespace, D1 database and Neon branch. `curl /mcp` returns `401` as expected (the endpoint is live and the auth gate is active before any credential is presented). `predeploy` rebuilt the three widget bundles first, so the deployed server is serving the current widget HTML, not a stale copy.

## Cross-client testing in Claude and ChatGPT

Connected `learn-mcp-step-09` as a custom connector in both clients (already set up from earlier steps' testing; reused rather than re-added) and asked "Using the learn-mcp-step-09 connector, list my company's orders." as the signed-in test account:

- **Claude:** `list_orders` rendered the `OrdersTable` widget — a real HTML table (Date/Customer/Items/Total columns), not plain text, with the correctly-labeled `Unverified` badge Claude shows for a custom connector's widget. Clicked its own "Load more" button and confirmed a new row (Sep 19, 2026, Faisalabad Textiles) appeared without a new model turn — proving the widget's own `app.callServerTool("list_orders", { cursor })` round-trip works, not just the model-initiated first call. Screenshot: `claude.png`.
- **ChatGPT:** the same prompt rendered the identical `OrdersTable` widget inline in the chat. Screenshot: `chatgpt.png`.

Both renders showed only the signed-in account's own orders (same company data as this account sees in steps 07/08, since step 09 reuses the same tenant module unchanged) — no cross-tenant mixing observed.

The other two widgets were tried in the same two sessions:

- **`SalesChart`** ("Now show me a sales summary chart grouped by month.") — rendered as CSS horizontal bars, one per month, in both Claude (`claude-chart.png`) and ChatGPT (`chatgpt-chart.png`). Same revenue figures in both (Dec 2025 $52,530 through Nov 2026 $140,270), confirming both clients hit the same company's data.
- **`OrderForm`** ("Place a new order for Karachi Foods: N units of Widget A.") — rendered the receipt in both clients, with a quantity field and a "Place another order" button:
  - **Claude** (`claude-order.png`): placed one order via the model, then clicked the widget's own "Place another order" button — this called `create_order` again directly through `app.callServerTool`, produced a second real order (confirmed by its own new order ID in the receipt), then the widget's `app.sendMessage` asked permission ("`learn-mcp-step-09` wants to send Claude a message") before relaying the "order placed" text into the conversation — allowed, and Claude correctly summarized that two orders had now been placed and flagged it in case that wasn't intended. This is exactly the host-mediated message-injection path the `build-mcp-app` skill describes, and Claude's own confirmation prompt in front of it.
  - **ChatGPT** (`chatgpt-order.png`): the model first called `list_orders` itself (to resolve "Karachi Foods"/"Widget A" to IDs), then `create_order`, rendering the same widget with a green "Order placed successfully" banner.

All of this was done against test data in my own company's own test database — no real money or real customers involved, same as the earlier `seed-company.ts`-loaded test companies from steps 07/08.

## Practice questions

Practice: 1 A, 2 B, 3 C, 4 D, 5 A, 6 B, 7 D, 8 C, 9 B, 10 C — **10/10** against the book's answer key.

## Still to do (by me, as the learner, not something to script)

- **A second test account in a different company**, same pattern as steps 07/08, to confirm each widget's data is scoped per-company, not just per-connector — all testing above used a single account.
- **Reflection**: to write now that all three widgets are confirmed working end to end in both clients.

## Reflection

- **What I learned:** How to build, bundle and deliver interactive React widgets through an MCP server.
- **What was hard, and how I got past it:** Keeping the widgets working in both Claude and ChatGPT, because their widget environments behave differently.
- **What I'll learn next on my own:** More advanced widget interactions, state management and cross-client testing.
