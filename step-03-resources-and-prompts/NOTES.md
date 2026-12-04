# Step 03: Resources and Prompts — Notes

**Live `/mcp` URL:** https://learn-mcp-step-03.tayyablaptop019.workers.dev/mcp

## What this server does

Builds on step 02's notes toolset (`list_notes`, `get_note`, `create_note`, `delete_note`, still KV-backed, in its own namespace `learn-mcp-step-03-notes`) and adds the other two MCP primitives:

- **Resource template `note://{id}`** — every saved note is also addressable as a resource. `resources/list` returns one entry per note (`note://<id>`, named `"<customer>: <preview>"`), and `resources/read` returns its text. Unknown ids raise a proper `ResourceNotFoundError` (wire code `-32602`).
- **Prompt `summarize_notes`** — one ready-made template with an optional `tag` argument, picked by the person (not called by the model on its own). Its messages tell the model to call `list_notes` (or read the matching `note://{id}` resources) and summarize, grouped by customer, with follow-ups called out.

## Who controls what (the three primitives)

| Primitive | Who decides to use it | This step's example |
| --- | --- | --- |
| Tool | The **model**, from the user's request | `list_notes`, `get_note`, `create_note`, `delete_note` |
| Resource | The **app or user**, to attach context on purpose | `note://{id}` |
| Prompt | The **user**, picking a ready-made template | `summarize_notes` |

## Tool, resource or prompt? — reviewing this server

- **The four notes tools stay tools.** Each represents an action the model decides to take based on what the user says ("save this", "what notes exist"), and `create_note`/`delete_note` have side effects a resource can never have (resources are read-only by definition).
- **Notes as resources is the right addition, not a duplicate.** A rep attaching `note://<id>` to a chat is a different user intent from asking the model to fetch it — the person chooses exactly which note becomes part of the conversation's context, instead of trusting the model to call `get_note` with the right id. Nothing should move: tools and resources serve genuinely different moments (model-initiated lookup vs. user-initiated attachment) even though they expose the same underlying data.
- **`summarize_notes` as a prompt is a reasonable fit for this step, but it's the primitive most likely to be replaced.** It only exists to demonstrate the primitive; in practice a rep would probably just type "summarize my notes for Karachi Foods" and let the model call `list_notes` itself, no slash command needed. Nothing here should become a skill yet (step 10 shows why), but if this bootcamp had a step 10 already, `summarize_notes` is exactly the kind of reusable procedure that would move there.

## Why MCP prompts are rarely used today, and how a skill differs

Prompts need the **user** to know a named prompt exists and to invoke it deliberately (often from a client's slash menu), which only works if the client surfaces a prompt picker at all — support varies a lot across clients. A skill served over MCP (step 10) is read by the **model** as a `skill://` resource and loaded automatically, by matching what the model is already trying to do, with no action from the user and no client-specific slash-menu support required. That is strictly more capable for "reusable procedure" use cases: the model decides when the procedure is relevant, the same way it decides when to call a tool, instead of requiring the user to remember a command name. Prompts remain in the spec and are not deprecated, but skills have taken over the job they were originally meant for.

## Notifications: `sendResourceListChanged` / `handler.notify`

`create_note` and `delete_note` call `handler.notify.resourcesChanged()` after writing to KV. This publishes `notifications/resources/list_changed` to every client with an open `subscriptions/listen` stream — but only on **the same running Worker isolate** that handled the write. `@modelcontextprotocol/server`'s `ServerNotifier` (what `handler.notify` is) is backed by an in-process event bus (`InMemoryServerEventBus`) created once at module scope; it is never shared across Cloudflare's distributed copies of this Worker. So if a `subscriptions/listen` stream is open on one isolate and `create_note` runs on a different isolate (likely, on Cloudflare's network), that listener never hears about it.

This is fine for this step because the notification is only a hint to refresh sooner — it is never the only way a client learns about a change. Any client that simply calls `resources/list` again always sees the current KV contents, regardless of which isolate answers that call, because KV (unlike the in-process notifier) *is* shared across every copy of the Worker. Worst case without the notification landing: a client's resource picker is a few seconds stale until it next lists resources, which does not change anything about correctness.

I was not able to get a working two-curl `subscriptions/listen` demonstration against `npm run dev` for this step: once the required `MCP-Protocol-Version: 2026-07-28` header is sent, the handler further requires a per-request `_meta` envelope on the JSON-RPC request that a conformant MCP client library supplies automatically but that isn't practical to hand-craft with plain curl (the 2026-07-28 spec's "per-request envelope" era). I verified the notification mechanism itself by reading `@modelcontextprotocol/server`'s compiled type declarations and source directly (`ServerNotifier`, `InMemoryServerEventBus`) instead, and confirmed `resources/list`/`resources/read` work correctly against both the local dev server and the live deployment via curl.

## How to run it

```bash
npm install
npm run dev        # starts the Worker locally with wrangler dev
```

## How to test it

- **Automated test:** `npm test` runs 8 Vitest tests: the 4 notes-tool tests carried over from step 2, plus new ones for `resources/list` + `resources/read` (including the not-found error), and `prompts/get` (with and without the `tag` argument).
- **Typecheck:** `npm run typecheck`.
- **MCP Inspector / curl:** against `http://127.0.0.1:8787/mcp` locally or the live URL above. Useful calls beyond `tools/call`: `resources/list`, `resources/read` (`params: { uri: "note://<id>" }`), `prompts/list`, `prompts/get` (`params: { name: "summarize_notes", arguments: { tag: "..." } }`).

## How to deploy it

```bash
npx wrangler deploy
```

Uses its own KV namespace (`learn-mcp-step-03-notes`), separate from steps 1–2's resources, so earlier steps keep working while they're graded.

## Tested in

**Claude (claude.ai):**

- **Tools still work after the connector move to step 03.** `Save a note — Ali at Karachi Foods wants a price list by Friday.` → `create_note` called, note saved. Confirms the new deployment is fully independent of step 02's.
- **Prompt (`summarize_notes`) is surfaced in the UI.** Clicking the "+" button next to the message box → **Plugins** lists every prompt from every connected server by its `title`, and `summarize_notes` appeared there as **"Summarize my notes"** (its configured title), alongside other connectors' prompts (`import-memory`, `morning`, `skill-creator`). Clicking it ran the prompt with no arguments and attached its generated message as a file named `summarize_notes_text` (238 bytes) showing the exact template text. Claude then answered: *"Karachi Foods — summary: There's one note on record: Ali at Karachi Foods has asked for a price list, due by Friday. That's an open follow-up item — no indication yet that it's been sent."*
- **Interesting finding: Claude chose the resource path, not the tool path.** The prompt's message offers two equivalent routes ("Call list_notes... or read the matching note://{id} resources"). The tool-call indicator read **"Used learn-mcp-step-03, read a file"** — Claude picked `resources/read` on `note://<id>` instead of calling `list_notes`. This confirms resources and tools can expose the same underlying data through genuinely different code paths, and the model is free to pick either one a prompt's wording allows.
- **No manual resource-attach picker found.** Neither the "+" menu nor the Plugins submenu for `learn-mcp-step-03` offers a way to browse and attach a specific `note://{id}` resource by hand (unlike "Upload or add files" / "Add from Google Drive", which do have pickers). So in claude.ai today, resources are reachable by the model (as seen above) but not yet exposed to the person as an attachable context item the way the submission checklist's "resource as context" idea implies. Worth revisiting as Claude's UI evolves.

**ChatGPT (Plugins / developer mode):**

- **Tools still work.** Same save-a-note prompt succeeded; the response explicitly noted it used the step 03 `create_note` tool "after the previous Step 02 tool was unavailable" — good independent confirmation that the two deployments don't share state.
- **No prompt picker.** The "+" menu lists `learn-mcp-step-03` as a plain `@mention`-style connector entry (next to "Add photos & files", "Web search", "Deep research", etc.), with no sign of `summarize_notes` as a separate command. Clicking the connector entry just inserts `@learn-mcp-step-03` into the message box — it does not open a prompt list the way Claude's Plugins panel does.
- **No resource picker either.** There's no separate way to browse or attach a `note://{id}` resource from the UI.
- **Natural-language fallback works fine without the prompt primitive.** Sending `@learn-mcp-step-03 Summarize my notes for Karachi Foods` made ChatGPT call `list_notes` itself and produce a structured summary table (customer, contact, total notes, requirement, deadline, follow-up status, a data-quality note about a duplicate entry) — functionally equivalent to what the `summarize_notes` prompt produces, just reached by the model deciding to call a tool rather than by the user picking a canned prompt.

**Conclusion:** both clients still treat tools as the dependable, universally-supported primitive. Claude surfaces prompts (by title, from a Plugins list) but not resources, as something the user can deliberately pick; ChatGPT currently surfaces neither as a dedicated UI affordance — it falls back to the model calling tools on its own, which still gets the same result. This matches the submission checklist's allowance to record how ChatGPT shows resources and prompts "today," since both are visibly still rolling out.

## Reflection

- **What I learned:** I learned that MCP's three primitives aren't interchangeable ways to expose the same data — they differ in *who decides to use them*, and that distinction should drive the design, not just convenience. Modeling the same notes as both a tool (`get_note`, model-initiated) and a resource (`note://{id}`, user-initiated attachment) made this concrete: the same underlying KV read serves two genuinely different user intents. I also learned that a server's "list changed" notifications are a best-effort hint, not a guarantee, once the server is stateless and horizontally distributed — correctness has to come from clients re-listing, not from the notification arriving.
- **What was hard, and how I got past it:** Threading the KV binding into the resource and prompt callbacks the same way I did for tools (via the `AsyncLocalStorage`-based env context from step 2) was straightforward reuse, but understanding exactly *why* `handler.notify.resourcesChanged()` wouldn't reliably reach every client took reading the SDK's own type declarations for `ServerNotifier`/`InMemoryServerEventBus` directly, since this is new enough that it isn't well documented outside the source. I also hit a wall trying to hand-craft a `subscriptions/listen` curl demo against the 2026-07-28 per-request envelope — I decided it wasn't worth reverse-engineering the envelope format by hand when the mechanism itself was already verifiable by reading the source and by testing `resources/list`/`resources/read` directly.
- **What I'll learn next on my own:** Testing in both clients showed something I hadn't expected: Claude picked `resources/read` over `list_notes` on its own, when `summarize_notes`'s wording left it a choice, and ChatGPT reached the same answer with neither prompts nor resources, just the model calling a tool. That tells me the model treats these primitives as interchangeable data sources far more than I assumed from reading the spec alone — the real distinguishing factor today is less "which primitive is correct" and more "which one the current client UI happens to expose to a person." I want to keep watching that as client support for resources and prompts rolls out further, and recheck it once step 4 adds auth and notes become per-user — a resource URI like `note://{id}` will need to be scoped so one user can't address another user's note by guessing an ID.
