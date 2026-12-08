// Step 03: Resources and Prompts — the other two MCP primitives.
//
// Builds on step 02's notes toolset (list_notes, get_note, create_note,
// delete_note, still backed by the NOTES KV namespace) and adds:
//   - a note://{id} resource template, so a note can be attached to a
//     chat by the app or the user, not just fetched by a tool the model
//     decides to call;
//   - one prompt, summarize_notes, a ready-made template a person picks
//     (e.g. from a slash menu) rather than something the model chooses.
//
// Who controls what: the MODEL picks tools; the APP OR USER picks which
// resources to attach; the USER picks which prompt to run. Putting
// read-only reference data behind a resource, and a repeatable request
// behind a prompt, gives the user control where they expect it instead
// of leaving everything to the model's judgment.
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { z } from "zod";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const envStorage = new AsyncLocalStorage<Env>();

/** Reads the KV binding for the request currently in flight. */
function getNotesKv(): KVNamespace {
  const env = envStorage.getStore();
  if (!env) {
    throw new Error("getNotesKv() called outside of a request");
  }
  return env.NOTES;
}

const NOTE_KEY_PREFIX = "note:";

const noteSchema = z.object({
  id: z.string().uuid().describe("The note's id."),
  customer: z.string().min(1).max(200).describe("The customer the note is about."),
  text: z.string().min(1).max(2000).describe("What was discussed or should be remembered."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 timestamp."),
});

type Note = z.infer<typeof noteSchema>;

// KV stores whatever JSON a `put()` call happened to write — nothing
// enforces the shape on the way in or out. A TypeScript cast on a
// `kv.get(key, "json")` result only satisfies the compiler, not the
// runtime, so a note written by an older version of this server (or
// corrupted some other way) would otherwise be trusted as well-formed
// and passed straight to a tool, resource or prompt. Routing every read
// through this one helper means a malformed stored value is treated as
// "not there" everywhere a note is read, in one place instead of three.
function parseStoredNote(raw: unknown, key: string): Note | null {
  if (raw === null) return null;
  const parsed = noteSchema.safeParse(raw);
  if (!parsed.success) {
    console.error(`Stored note at key "${key}" failed validation`, parsed.error.message);
    return null;
  }
  return parsed.data;
}

async function readNote(id: string): Promise<Note | null> {
  const key = NOTE_KEY_PREFIX + id;
  const stored = await getNotesKv().get(key, "json");
  return parseStoredNote(stored, key);
}

async function listAllNotes(): Promise<Note[]> {
  const kv = getNotesKv();
  // KV's list() enumerates keys by prefix; it does not support a
  // server-side filter, so for this small notes demo we fetch every
  // note and filter in memory. KV is eventually consistent (a write can
  // take up to a minute to reach every region), which is fine for notes
  // — real business data moves to Postgres from step 5.
  const listed = await kv.list({ prefix: NOTE_KEY_PREFIX });
  return (
    await Promise.all(
      listed.keys.map((key) => kv.get(key.name, "json").then((raw) => parseStoredNote(raw, key.name))),
    )
  ).filter((note): note is Note => note !== null);
}

// Shared by list_notes and summarize_notes: an optional [since, until)
// window over a note's createdAt timestamp. ISO 8601 strings compare
// correctly with plain string comparison, so no Date parsing is needed
// to filter — only to validate the input is a real, parseable date.
const dateRangeSchema = z.object({
  since: z
    .string()
    .datetime({ message: "since must be an ISO 8601 date-time, e.g. 2026-11-01T00:00:00Z" })
    .optional()
    .describe(
      "Only include notes created at or after this ISO 8601 date-time. Omit for no lower bound.",
    ),
  until: z
    .string()
    .datetime({ message: "until must be an ISO 8601 date-time, e.g. 2026-11-30T23:59:59Z" })
    .optional()
    .describe(
      "Only include notes created before this ISO 8601 date-time. Omit for no upper bound.",
    ),
});

function filterByDateRange(notes: Note[], since?: string, until?: string): Note[] {
  return notes.filter((note) => {
    if (since && note.createdAt < since) return false;
    if (until && note.createdAt >= until) return false;
    return true;
  });
}

// Shared by summarize_notes's single prompt-message builder, so the
// date-range and customer-filter wording isn't duplicated between the
// "has a tag" and "no tag" branches the way the original version did.
function buildSummarizePromptText(tag: string | undefined, since: string | undefined, until: string | undefined): string {
  const scope = tag ? "what's been happening with " + tag : "this week's customer notes";
  const filterPart = tag ? ' with customer: "' + tag + '"' : " with no customer filter";
  const rangePart =
    (since ? ' since: "' + since + '"' : "") + (until ? ' until: "' + until + '"' : "");
  const rangeNote =
    since && until
      ? " created between " + since + " and " + until
      : since
        ? " created on or after " + since
        : until
          ? " created before " + until
          : "";
  return (
    "Call list_notes" +
    filterPart +
    rangePart +
    " (or read the matching note://{id} resources) and write a short summary of " +
    scope +
    rangeNote +
    ", grouping related notes and calling out anything that still needs follow-up."
  );
}

function noteResourceUri(id: string): string {
  return `note://${id}`;
}

function noteResourceName(note: Note): string {
  const preview = note.text.length > 60 ? `${note.text.slice(0, 57)}...` : note.text;
  return `${note.customer}: ${preview}`;
}

/**
 * Builds a fresh MCP server and registers this step's tools, resources
 * and prompt on it. Called by createMcpHandler for every request — never
 * reused across requests, so it is safe to build it from scratch here.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List customer notes",
      description:
        "List saved customer call notes, most recent first. Optionally filter to one customer by name. Use this when the user wants to see notes that already exist, such as 'what notes do we have on Karachi Foods' or 'show me all the notes'.",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(1, "customer cannot be empty or whitespace-only")
          .max(200)
          .optional()
          .describe(
            "Only return notes for this customer name, e.g. 'Karachi Foods'. Omit to list every note.",
          ),
        ...dateRangeSchema.shape,
      }),
      outputSchema: z.object({ notes: z.array(noteSchema) }),
      annotations: {
        title: "List customer notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ customer, since, until }) => {
      const notes = await listAllNotes();
      const byCustomer = customer
        ? notes.filter((note) => note.customer.toLowerCase() === customer.toLowerCase())
        : notes;
      const filtered = filterByDateRange(byCustomer, since, until);
      filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      return {
        content: [
          {
            type: "text",
            text:
              filtered.length === 0
                ? customer
                  ? `No notes found for "${customer}".`
                  : "No notes saved yet."
                : `${filtered.length} note(s)${customer ? ` for "${customer}"` : ""}:\n` +
                  filtered
                    .map((note) => `- [${note.id}] ${note.customer}: ${note.text}`)
                    .join("\n"),
          },
        ],
        structuredContent: { notes: filtered },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a customer note",
      description:
        "Get the full text of one saved customer note by its id. Use this after list_notes, once you know which note the user means.",
      inputSchema: z.object({
        id: z
          .string()
          .uuid("id must be a valid note id (a UUID), as returned by list_notes or create_note")
          .describe("The note's id, as returned by list_notes or create_note."),
      }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: {
        title: "Get a customer note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await readNote(id);
      if (!note) {
        return {
          content: [
            {
              type: "text",
              text: `No note found with id "${id}". Call list_notes to see which ids exist.`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `${note.customer}: ${note.text}`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Save a customer note",
      description:
        "Save a new note about a customer call or visit — what was discussed and any follow-up. Use this whenever the user describes something that happened with a customer and wants it remembered, e.g. 'Ali at Karachi Foods wants a price list on Friday'.",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(1, "customer cannot be empty or whitespace-only")
          .max(200)
          .describe("The customer's name, e.g. 'Karachi Foods'."),
        text: z
          .string()
          .trim()
          .min(1, "text cannot be empty or whitespace-only")
          .max(2000)
          .describe(
            "What happened or what to remember, e.g. 'Called Ali, wants a price list on Friday.'",
          ),
      }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: {
        title: "Save a customer note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer, text }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        customer,
        text,
        createdAt: new Date().toISOString(),
      };
      await getNotesKv().put(NOTE_KEY_PREFIX + note.id, JSON.stringify(note));
      // Best-effort: tells any client with an open subscriptions/listen
      // stream on *this same Worker isolate* that the resource list
      // changed, so it can re-run resources/list instead of relying on
      // a stale cache. See the module-level comment on `handler.notify`
      // below for why this doesn't reach every client.
      handler.notify.resourcesChanged();
      return {
        content: [
          {
            type: "text",
            text: `Saved note [${note.id}] for ${note.customer}.`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a customer note",
      description:
        "Permanently delete a saved note by id. This cannot be undone, so only call it when the user explicitly asks to remove or delete a note — never just because a note looks out of date.",
      inputSchema: z.object({
        id: z
          .string()
          .uuid("id must be a valid note id (a UUID), as returned by list_notes")
          .describe("The note's id to delete, as returned by list_notes."),
      }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: {
        title: "Delete a customer note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const existing = await readNote(id);
      if (!existing) {
        return {
          content: [
            {
              type: "text",
              text: `No note found with id "${id}". It may already be deleted — call list_notes to check.`,
            },
          ],
          isError: true,
        };
      }
      await getNotesKv().delete(NOTE_KEY_PREFIX + id);
      handler.notify.resourcesChanged();
      return {
        content: [
          {
            type: "text",
            text: `Deleted note [${id}] for ${existing.customer}.`,
          },
        ],
        structuredContent: { id, deleted: true },
      };
    },
  );

  // --- Resources ---------------------------------------------------
  //
  // Each note is also readable at note://{id}, so a rep can attach a
  // specific note to the conversation directly (the app or user picks
  // it), instead of the model having to call get_note on their behalf.
  const noteResourceTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const notes = await listAllNotes();
      return {
        resources: notes.map((note) => ({
          uri: noteResourceUri(note.id),
          name: noteResourceName(note),
          mimeType: "text/plain",
        })),
      };
    },
  });

  server.registerResource(
    "note",
    noteResourceTemplate,
    {
      title: "Customer note",
      description: "A saved customer call note, addressed as note://{id}.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      // A malformed id (not shaped like a UUID at all) is a different
      // problem from a well-formed id that simply has no matching note:
      // the former is a bad request (InvalidParams), the latter is
      // ResourceNotFound. Telling them apart gives the model — or a
      // person debugging a hand-typed note:// URI — a clearer signal
      // than "not found" for both.
      if (!UUID_PATTERN.test(id)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Invalid note resource URI "${uri.href}": the id must be a valid UUID, as returned by list_notes or create_note.`,
        );
      }
      const note = await readNote(id);
      if (!note) {
        throw new ResourceNotFoundError(uri.href);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: `${note.customer}: ${note.text}`,
          },
        ],
      };
    },
  );

  // --- Prompts -------------------------------------------------------
  //
  // One prompt, summarize_notes: a ready-made template a person picks
  // (e.g. from a slash menu) to start a task, rather than something the
  // model decides to call. Its messages point the model at the notes
  // tools and resources instead of trying to summarize from nothing.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description: "Summarize saved customer notes, optionally filtered to one customer and/or a date range.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .min(1, "tag cannot be empty or whitespace-only")
          .max(200)
          .optional()
          .describe("Only summarize notes for this customer name. Omit to summarize every note."),
        ...dateRangeSchema.shape,
      }),
    },
    ({ tag, since, until }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: buildSummarizePromptText(tag, since, until),
          },
        },
      ],
    }),
  );

  return server;
}

// Created once, at module scope, when the Worker starts. The handler
// object itself holds no per-request data: it calls createServer() fresh
// for every request that reaches /mcp. `handler.notify` is a small
// in-process event bus (see @modelcontextprotocol/server's
// ServerNotifier) that only reaches subscriptions/listen streams open on
// *this same running Worker isolate* — Cloudflare may run many copies of
// this Worker across isolates and data centers, and this bus is not
// shared between them. That's fine for this step: the notification is
// only a hint to refresh sooner, and any client simply re-running
// resources/list always sees the current KV contents regardless of which
// isolate answers it.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  // Wraps the SDK handler to make this request's `env` (and therefore the
  // NOTES KV binding) available to tool and resource callbacks via
  // envStorage, without ever storing it at module scope where it could
  // leak between requests.
  fetch(request, env, ctx) {
    return envStorage.run(env, () => handler(request, env, ctx));
  },
} satisfies ExportedHandler<Env>;
