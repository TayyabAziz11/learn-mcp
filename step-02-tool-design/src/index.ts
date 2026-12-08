// Step 02: Designing Good Tools.
//
// Replaces step 01's demo tools with a small "notes" toolset for
// Stockroom's sales reps: list_notes, get_note, create_note, delete_note.
// Notes live in a Cloudflare Workers KV namespace (binding NOTES), never
// in the Worker's memory.
//
// Why memory would fail: Cloudflare may run many copies of this Worker,
// across many isolates and data centers, and any one of them can answer
// the next request. A `let notes = []` at module scope would only be
// visible to the single isolate that happened to handle the write — the
// very next call could land on a different copy that never saw it, so
// the note would appear to vanish. KV is a separate store every copy of
// the Worker can read and write, so the data survives regardless of
// which copy answers which request.
//
// The factory passed to createMcpHandler only receives { era, authInfo,
// requestInfo } (see @modelcontextprotocol/server's McpRequestContext) —
// it is never handed `env`, so tool callbacks can't close over the KV
// binding directly. We thread `env` through an AsyncLocalStorage, the
// same technique the SDK itself uses internally for auth context
// (`getMcpAuthContext`/`runWithAuthContext` in agents/mcp/server).
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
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
  id: z.string().uuid().describe("The note's id."),
  customer: z.string().min(1).max(200).describe("The customer the note is about."),
  text: z.string().min(1).max(2000).describe("What was discussed or should be remembered."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 timestamp."),
});

type Note = z.infer<typeof noteSchema>;

// KV stores whatever JSON a `put()` call happened to write — nothing
// enforces the shape on the way in or out. A TypeScript `as Note` cast on
// a `kv.get(key, "json")` result only tells the compiler to trust the
// value; it does nothing at runtime, so a note written by an older
// version of this server (or corrupted some other way) would still be
// trusted as a well-formed Note and could crash a caller downstream.
// Running it through noteSchema's own safeParse at read time instead
// means a malformed stored value is treated as "not found" rather than
// silently passed on to a tool's response.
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

/**
 * Builds a fresh MCP server and registers this step's tools on it.
 * Called by createMcpHandler for every request — never reused across
 * requests, so it is safe to build it from scratch each time.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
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
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of KV keys to scan in this page. Defaults to 50, max 100."),
        cursor: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Pass the cursor from a previous list_notes call's structured result to fetch the next page. Omit to start from the beginning.",
          ),
      }),
      outputSchema: z.object({
        notes: z.array(noteSchema),
        cursor: z
          .string()
          .optional()
          .describe("Pass this back as cursor to fetch the next page. Absent when there are no more notes."),
      }),
      annotations: {
        title: "List customer notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ customer, limit, cursor }) => {
      const kv = getNotesKv();
      // KV's own list() is cursor-based and paginated server-side: it
      // never asks us to enumerate every key in the namespace up front.
      // Filtering by customer still happens per-page rather than globally
      // (KV has no server-side filter), so a customer filter combined
      // with cursor may need more than one page to find a match — that's
      // a real, documented tradeoff of this small KV-backed demo, not a
      // bug. Real filtered search moves to Postgres from step 5.
      const listed = await kv.list({
        prefix: NOTE_KEY_PREFIX,
        limit: limit ?? 50,
        cursor,
      });
      const notes = (
        await Promise.all(
          listed.keys.map((key) => kv.get(key.name, "json").then((raw) => parseStoredNote(raw, key.name))),
        )
      ).filter((note): note is Note => note !== null);
      const filtered = customer
        ? notes.filter((note) => note.customer.toLowerCase() === customer.toLowerCase())
        : notes;
      filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const nextCursor = listed.list_complete ? undefined : listed.cursor;

      return {
        content: [
          {
            type: "text",
            text:
              filtered.length === 0
                ? customer
                  ? `No notes found for "${customer}" on this page.`
                  : "No notes on this page."
                : `${filtered.length} note(s)${customer ? ` for "${customer}"` : ""}:\n` +
                  filtered
                    .map((note) => `- [${note.id}] ${note.customer}: ${note.text}`)
                    .join("\n"),
          },
          ...(nextCursor
            ? [
                {
                  type: "text" as const,
                  text: `More notes exist — call list_notes again with cursor "${nextCursor}" to see them.`,
                },
              ]
            : []),
        ],
        structuredContent: { notes: filtered, cursor: nextCursor },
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

  return server;
}

// Created once, at module scope, when the Worker starts. The handler
// object itself holds no per-request data: it calls createServer() fresh
// for every request that reaches /mcp.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  // Wraps the SDK handler to make this request's `env` (and therefore the
  // NOTES KV binding) available to tool callbacks via envStorage, without
  // ever storing it at module scope where it could leak between requests.
  fetch(request, env, ctx) {
    return envStorage.run(env, () => handler(request, env, ctx));
  },
} satisfies ExportedHandler<Env>;
