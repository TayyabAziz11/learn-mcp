# Step 02: Designing Good Tools — Notes

**Live `/mcp` URL:** https://learn-mcp-step-02.tayyablaptop019.workers.dev/mcp

## What this server does

A small "notes" toolset for Stockroom's sales reps to log and retrieve customer call notes:

- `list_notes(customer?, limit?, cursor?)` — list saved notes, optionally filtered to one customer, paginated (`readOnlyHint`)
- `get_note(id)` — fetch one note's full text by id (`readOnlyHint`)
- `create_note(customer, text)` — save a new note
- `delete_note(id)` — permanently delete a note (`destructiveHint`)

Notes are stored in a dedicated Cloudflare Workers KV namespace (`learn-mcp-step-02-notes`, bound as `NOTES`), never in the Worker's memory, so any copy of the Worker can read and write them. Every tool returns a short text summary *and* `structuredContent` built from a shared Zod schema. Errors (an unknown note id) are returned as `isError: true` with a message that tells the model what to do next, instead of throwing.

## Input validation and data integrity

- **UUIDs validated at the schema, not just the handler.** `get_note` and `delete_note`'s `id` field is `z.string().uuid(...)`, so a malformed id (not shaped like a UUID at all) is rejected by the input schema itself with a clear message, before the handler ever runs — rather than reaching `readNote`/KV and only then returning "not found".
- **`customer` and `text` reject whitespace-only input.** Every string input that matters uses `.trim().min(1, "...")`, so `"   "` is treated the same as `""` — trimmed to nothing, then rejected — and a value that's valid but has stray surrounding whitespace (e.g. `"  Karachi Foods  "`) is silently cleaned up rather than stored with the whitespace baked in.
- **Stored KV JSON is validated on the way *out*, not just trusted.** `readNote` and `list_notes` both run whatever `kv.get(..., "json")` returns through `noteSchema.safeParse` (`parseStoredNote`) instead of a TypeScript `as Note` cast. A cast only satisfies the compiler; it does nothing at runtime, so a note written by an older version of this server, or corrupted some other way, would previously have been passed straight to a tool's response unchecked. Now a value that fails the schema is logged and treated as if it weren't there, rather than handed on to a caller.
- **Cursor-based pagination for `list_notes`.** `limit` (max 100, default 50) and `cursor` are passed straight through to KV's own `list()` call, which is itself cursor-paginated — this server never has to enumerate every key in the namespace to answer one `list_notes` call. When more notes exist than fit in one page, the result's `structuredContent.cursor` carries the exact value to pass back in the next call, and the text summary says so explicitly. One real, documented tradeoff: KV has no server-side filter, so a `customer` filter combined with a small `limit` may need more than one page to find a match for that customer — the fix for genuinely filtered search is moving business data to Postgres from step 5, not something to work around here.

## How tool design was chosen

- **Names** match exactly what the prompt specified and what a user would say (`list_notes`, not `fetch_all`), so claude.ai's on-demand tool search can match them against the user's own words.
- **Descriptions** say *when* to call the tool, not just what it does (e.g. `delete_note`'s description warns it's irreversible and tells the model not to call it just because a note "looks out of date").
- **Schemas** are tight: required fields, `min`/`max` string lengths, and a `.describe()` on every field.
- `src/bad-example.ts` and [TOOL-DESIGN-COMPARISON.md](TOOL-DESIGN-COMPARISON.md) show a deliberately bad version (`do_thing`, vague name, `z.any()` input, throws raw errors) next to `delete_note`, with a written comparison of why the good version gets called correctly more often.

## How to run it

```bash
npm install
npm run dev        # starts the Worker locally with wrangler dev
```

## How to test it

- **Automated tests:** `npm test` runs 12 Vitest tests (`@cloudflare/vitest-plugin`):
  - the original 4: a note saved via `create_note` is visible to `list_notes` and `get_note`; `delete_note` removes a note so it no longer appears; and 20 concurrent `create_note` calls each keep their own customer and text with no cross-talk;
  - a well-formed but unknown UUID returns a recoverable "No note found" error from `get_note`, distinct from a malformed (non-UUID) id, which is rejected by the schema itself with a message naming "UUID";
  - `create_note` rejects an empty customer name, a whitespace-only customer name, and whitespace-only note text, and trims surrounding whitespace from an otherwise-valid customer/text pair;
  - `delete_note` rejects a malformed id the same way `get_note` does;
  - `list_notes` with `limit: 1` returns a `cursor` when more notes exist, and that cursor correctly fetches the next page; a `limit` above the 100 maximum is rejected.
- **Typecheck:** `npm run typecheck`.
- **MCP Inspector / curl:** same as step 1, against `http://127.0.0.1:8787/mcp` or the live URL above. Verified against the **deployed** URL after redeploying with these changes: `tools/list` now shows `list_notes`'s `inputSchema` with `limit`/`cursor` properties and `outputSchema` with a `cursor` property, and a `get_note` call with `{"id":"not-a-real-id"}` returns `isError: true` with a message naming "UUID" rather than reaching KV at all.

## How to deploy it

```bash
npx wrangler deploy
```

Uses its own KV namespace (`learn-mcp-step-02-notes`), separate from step 1's resources, so step 1 keeps working while it's graded.

## Tested in

- ✅ **Claude (claude.ai)** — custom connector, all 5 tool-selection prompts picked the right tool with no tool name mentioned (`claude.png` shows `get_note` being called after "pull up the full details of that note you just saved"). Claude did **not** show a confirmation prompt before the destructive `delete_note` call, even though it's annotated `destructiveHint: true`.
- ✅ **ChatGPT (Plugins / custom MCP server)** — same 5 prompts, same tools picked correctly (`chatgpt.png` shows `list_notes` and then `delete_note`). ChatGPT **did** ask for explicit "Allow?" confirmation before running the destructive `delete_note` call.

### The five tool-selection prompts

None of these name a tool; all five picked the correct one in both clients:

1. "What notes do we have on Karachi Foods?" → `list_notes` (filtered)
2. "Save a note — Ali at Karachi Foods wants a price list by Friday." → `create_note`
3. "Can you pull up the full details of that note you just saved?" → `get_note`
4. "Show me every note we've saved so far." → `list_notes` (unfiltered)
5. "That last note is wrong, please remove it." → `delete_note`

## Practice questions

Practice: 1 B, 2 A, 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D (10/10, answered without AI, before opening the answer key)

## Reflection

- **What I learned:** I learned how much of an MCP tool's correctness lives in its name, description and schema rather than its code — the model never reads the implementation, only those three things, so writing them well is the real interface design work. I also saw first-hand that `destructiveHint` is only a *hint*: ChatGPT used it to show a confirmation prompt before deleting a note, but Claude.ai called `delete_note` straight away with no confirmation. That told me annotations alone don't guarantee a safety check — a real guarantee needs the elicitation primitive, which is coming in step 16.
- **What was hard, and how I got past it:** The trickiest part was realizing that the factory function passed to `createMcpHandler` never receives `env`, so a tool callback can't just reach for the KV binding directly — I had to thread it through with an `AsyncLocalStorage`, the same pattern the SDK itself already uses internally for auth context. Reading the SDK's own compiled `.d.ts`/`.js` files to see exactly what the factory is and isn't given was what unblocked me.
- **What I'll learn next on my own:** I want to look more closely at claude.ai's on-demand tool search (the "names are search keys" idea from this step) by deliberately renaming a tool to something vague and seeing whether it still gets picked for the same prompts — before step 4 adds auth and the notes become per-user.
