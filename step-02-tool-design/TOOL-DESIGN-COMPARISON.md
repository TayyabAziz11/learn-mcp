# Bad design vs. good design: one tool, two ways

`src/bad-example.ts` defines `do_thing`, a deliberately badly designed tool.
It is never registered or imported by `src/index.ts` — it exists only for
this comparison. Here it is next to `delete_note`, the real tool it is
modeled on, from `src/index.ts`.

| | `do_thing` (bad) | `delete_note` (good) |
| --- | --- | --- |
| **Name** | `do_thing` — tells the model nothing about what it does | `delete_note` — says exactly what happens |
| **Description** | `"Does something with the data."` — doesn't say when to call it, what "mode" or "data" mean, or that it's irreversible | Explains what it does, when to call it, and warns it's irreversible |
| **Input schema** | `data: z.any()`, `mode: z.string().optional()` — no shape, no limits, no enum | `id: z.string().min(1)` with a `.describe()` saying where the id comes from |
| **Validation** | None: bad input (e.g. `mode: "delete"` with no `id`) is only caught deep inside the handler | Zod rejects a missing or empty `id` before the handler runs |
| **Errors** | `throw new Error("bad input")` — an opaque failure the model can't act on | Returns `isError: true` with a message that says what to do next (`"call list_notes to check"`) |
| **Output** | A plain string (`"ok: " + JSON.stringify(data)`), no `structuredContent` | `structuredContent: { id, deleted: true }` alongside a human-readable summary |
| **Annotations** | None — a host has no way to know this is destructive | `destructiveHint: true`, so hosts can ask for confirmation before calling it |

## Why the good version gets called correctly more often

The model never reads the tool's implementation — only its name,
description and schema (see [17.2 How does the model pick the right
tool?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/a-tool-is-its-description/)).
`do_thing` gives it almost nothing to go on: a generic verb, a vague
description, and a schema that accepts anything. Faced with a user saying
"delete that note", the model has no reliable way to know whether
`do_thing` is even relevant, or what `mode` and `data` should contain if
it is. It would have to guess, and guesses produce wrong calls.

`delete_note` removes every one of those guesses. The name matches how a
user and the model would describe the action. The description states the
precondition (the id must already exist) and the consequence
(irreversible), so the model only calls it when the user actually asked
for a delete. The schema accepts exactly one required string, so there is
nothing ambiguous to fill in. And because the schema and description are
specific, claude.ai's on-demand tool search (which matches tools against
words in the user's request — see this step's "Names are search keys" key
concept) is far more likely to surface `delete_note` for a request that
mentions deleting or removing a note, and far less likely to surface a
tool named `do_thing` for anything.

The annotation difference matters once a host is deciding whether to ask
the user to confirm. `destructiveHint: true` lets a host show a
confirmation prompt before an irreversible action; `do_thing` carries no
such signal, so a host has no basis for treating it with any more caution
than a harmless read.
