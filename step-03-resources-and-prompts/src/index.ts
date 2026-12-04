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
import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";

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
  id: z.string().describe("The note's id."),
  customer: z.string().describe("The customer the note is about."),
  text: z.string().describe("What was discussed or should be remembered."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 timestamp."),
});

type Note = z.infer<typeof noteSchema>;

async function readNote(id: string): Promise<Note | null> {
  const stored = await getNotesKv().get(NOTE_KEY_PREFIX + id, "json");
  return (stored as Note | null) ?? null;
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
    await Promise.all(listed.keys.map((key) => kv.get(key.name, "json")))
  ).filter((note): note is Note => note !== null);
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
          .min(1)
          .max(200)
          .optional()
          .describe(
            "Only return notes for this customer name, e.g. 'Karachi Foods'. Omit to list every note.",
          ),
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
    async ({ customer }) => {
      const notes = await listAllNotes();
      const filtered = customer
        ? notes.filter((note) => note.customer.toLowerCase() === customer.toLowerCase())
        : notes;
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
        id: z.string().min(1).describe("The note's id, as returned by list_notes or create_note."),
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
          .min(1)
          .max(200)
          .describe("The customer's name, e.g. 'Karachi Foods'."),
        text: z
          .string()
          .min(1)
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
        id: z.string().min(1).describe("The note's id to delete, as returned by list_notes."),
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
      description: "Summarize saved customer notes, optionally filtered to one customer.",
      argsSchema: z.object({
        tag: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Only summarize notes for this customer name. Omit to summarize every note."),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: tag
              ? `Call list_notes with customer: "${tag}" (or read the matching note://{id} resources) and write a short summary of what's been happening with ${tag}, grouping related notes and calling out anything that still needs follow-up.`
              : `Call list_notes with no filter (or read the note://{id} resources) and write a short summary of this week's customer notes, grouped by customer, calling out anything that still needs follow-up.`,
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
