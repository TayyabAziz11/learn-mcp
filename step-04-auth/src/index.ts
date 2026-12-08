// Step 04: Authorization with Better Auth and D1.
//
// Builds on step 03's notes toolset, resource and prompt, and protects
// /mcp with OAuth (see auth.ts): every call now needs a valid access
// token, minted by Better Auth and verified locally by requireMcpAuth
// against its JWKS. The token's "sub" claim is the signed-in user's id;
// its "orgId" claim is the company they chose when they connected — a
// stable fact as of token mint time, so it's safe to trust from the
// token. Their ROLE is never put in the token: it's looked up fresh from
// the membership table on every request (getCallerContext, below), so a
// demotion or removal takes effect on the user's very next call instead
// of waiting for the token to expire. Per AGENTS.md's multi-tenancy
// rules, no tool, resource or prompt ever takes a company or user ID as
// an argument — they always come from the verified caller context.
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth, mcpResource, MISSING_BETTER_AUTH_SECRET } from "./auth";
import { consentPage, signInPage } from "./pages";

/** The verified facts about who is calling, available to every tool,
 * resource and prompt handler for the request currently in flight. */
interface CallerContext {
  env: Env;
  userId: string;
  orgId: string;
  role: string;
}

const callerStorage = new AsyncLocalStorage<CallerContext>();

/** Reads the verified caller context for the request currently in flight. */
function getCaller(): CallerContext {
  const caller = callerStorage.getStore();
  if (!caller) {
    throw new Error("getCaller() called outside of an authenticated /mcp request");
  }
  return caller;
}

/** Reads the KV binding for the request currently in flight. */
function getNotesKv(): KVNamespace {
  return getCaller().env.NOTES;
}

// Every note key is scoped to the company AND the user within it — not
// just the company — so one person's notes are never listed or readable
// by a co-worker in the same organization, even an admin. (list_notes has
// no "whose notes" argument on purpose: per AGENTS.md, a tool never takes
// a user or company id as input, so there is no way to ask for anyone
// else's prefix.)
function userNoteKeyPrefix(): string {
  const { orgId, userId } = getCaller();
  return `org:${orgId}:user:${userId}:note:`;
}

function userNoteKey(id: string): string {
  return userNoteKeyPrefix() + id;
}

const noteSchema = z.object({
  id: z.string().describe("The note's id."),
  customer: z.string().describe("The customer the note is about."),
  text: z.string().describe("What was discussed or should be remembered."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 timestamp."),
});

type Note = z.infer<typeof noteSchema>;

/** Validates a value read back from KV against noteSchema instead of
 * trusting a TypeScript cast, which does nothing at runtime. A value that
 * fails to parse (corrupted, or written by a future/older schema version)
 * is logged and treated as absent rather than handed on to a caller. */
function parseStoredNote(raw: unknown, key: string): Note | null {
  if (raw === null) return null;
  const result = noteSchema.safeParse(raw);
  if (!result.success) {
    console.error(`Skipping malformed note at KV key "${key}":`, result.error.message);
    return null;
  }
  return result.data;
}

async function readNote(id: string): Promise<Note | null> {
  const key = userNoteKey(id);
  const stored = await getNotesKv().get(key, "json");
  return parseStoredNote(stored, key);
}

async function listAllNotes(): Promise<Note[]> {
  const kv = getNotesKv();
  // KV's list() enumerates keys by prefix; it does not support a
  // server-side filter, so for this small notes demo we fetch every
  // matching note and filter in memory. KV is eventually consistent (a
  // write can take up to a minute to reach every region), which is fine
  // for notes — real business data moves to Postgres from step 5.
  //
  // One list() call only returns a page of keys (1,000 by default), so a
  // user with more notes than that would otherwise silently lose the rest:
  // follow the cursor until KV reports list_complete.
  const keys: KVNamespaceListKey<unknown>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const listed = await kv.list({ prefix: userNoteKeyPrefix(), cursor });
    keys.push(...listed.keys);
    if (listed.list_complete) break;
    cursor = listed.cursor;
  }
  const notes = await Promise.all(
    keys.map(async (key) => parseStoredNote(await kv.get(key.name, "json"), key.name)),
  );
  return notes.filter((note): note is Note => note !== null);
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
    name: "learn-mcp-step-04",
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
      await getNotesKv().put(userNoteKey(note.id), JSON.stringify(note));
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
      await getNotesKv().delete(userNoteKey(id));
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

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in the caller's own company and their role (admin or member). Admins only — ask the user to have an admin run this if it's refused.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string().describe("The member's user id."),
            name: z.string().describe("The member's display name."),
            email: z.string().describe("The member's email address."),
            role: z.string().describe("The member's role: \"admin\" or \"member\"."),
          }),
        ),
      }),
      annotations: {
        title: "List company members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const caller = getCaller();
      if (caller.role !== "admin") {
        // A clear, recoverable 403-style error, not a thrown exception:
        // the model can relay it to the user rather than treating it as
        // a broken tool call.
        return {
          content: [
            {
              type: "text",
              text: "403: only a company admin can list members. Ask an admin in your company to run this instead.",
            },
          ],
          isError: true,
        };
      }
      const { results } = await caller.env.DB.prepare(
        `SELECT m.userId as userId, u.name as name, u.email as email, m.role as role
         FROM member m JOIN user u ON u.id = m.userId
         WHERE m.organizationId = ?
         ORDER BY u.name ASC`,
      )
        .bind(caller.orgId)
        .all<{ userId: string; name: string; email: string; role: string }>();
      return {
        content: [
          {
            type: "text",
            text:
              results.length === 0
                ? "No members found."
                : results.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n"),
          },
        ],
        structuredContent: { members: results },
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

function unauthorizedMembershipResponse(message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }),
    { status: 403, headers: { "Content-Type": "application/json" } },
  );
}

export default {
  // Every path except /mcp is handed to Better Auth's own handler: it
  // serves both its /api/auth/* routes (sign-in, sign-up, the
  // organization endpoints, JWKS, ...) and the RFC 8414/9728
  // /.well-known/* discovery documents, which its oauth-provider plugin
  // answers directly from the request's pathname regardless of basePath.
  //
  // /mcp itself is wrapped with requireMcpAuth, which verifies the bearer
  // token locally against the JWKS (signature, issuer, audience, expiry)
  // and hands back the verified claims. From those we re-check the
  // caller's current membership and role in D1 on every single request
  // (never trusting a cached or token-embedded role) and make the result
  // available to every tool, resource and prompt handler via
  // callerStorage.
  fetch(request, env, ctx) {
    // auth.ts can't tell a genuinely missing BETTER_AUTH_SECRET apart from
    // one that failed to bind, at module scope, without calling the
    // randomness API the Workers runtime refuses to run there — so it falls
    // back to this fixed placeholder instead and leaves the real check to
    // request time, where failing safe (reject every request) instead of
    // failing open (sign with a placeholder every reader of this file can
    // see) is actually possible.
    if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET === MISSING_BETTER_AUTH_SECRET) {
      return new Response("Server misconfigured: BETTER_AUTH_SECRET is not set.", { status: 500 });
    }
    const url = new URL(request.url);
    // These two pages are the application-served half of the OAuth flow
    // (see src/pages.ts and auth.ts's mcp({ loginPage, consentPage })):
    // Better Auth has no hosted UI of its own for them.
    if (url.pathname === "/sign-in") {
      return signInPage(url);
    }
    if (url.pathname === "/consent") {
      return consentPage(url);
    }
    if (url.pathname !== "/mcp") {
      return auth.handler(request);
    }
    return requireMcpAuth(
      auth,
      async (req, claims) => {
        const userId = claims.sub;
        const orgId = typeof claims.orgId === "string" ? claims.orgId : undefined;
        if (!userId || !orgId) {
          return unauthorizedMembershipResponse(
            "Access token is missing the user or organization it was issued for.",
          );
        }
        const membership = await env.DB.prepare(
          "SELECT role FROM member WHERE userId = ? AND organizationId = ?",
        )
          .bind(userId, orgId)
          .first<{ role: string }>();
        if (!membership) {
          // The token is still valid, but the user was removed from (or
          // never belonged to) this organization since it was issued —
          // this is exactly the re-check AGENTS.md requires on every
          // request, not just at token-mint time.
          return unauthorizedMembershipResponse(
            "You are no longer a member of the organization this session was authorized for.",
          );
        }
        const caller: CallerContext = { env, userId, orgId, role: membership.role };
        return callerStorage.run(caller, () => handler(req, env, ctx));
      },
      { resource: mcpResource },
    )(request);
  },
} satisfies ExportedHandler<Env>;
