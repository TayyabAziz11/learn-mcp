// Step 01: Hello World — a minimal remote MCP server.
//
// Served over Streamable HTTP at /mcp, using Cloudflare's stateless
// createMcpHandler (from `agents/mcp/server`) and MCP SDK v2
// (`@modelcontextprotocol/server`). The handler itself is created once,
// when this module is first evaluated (when the Worker starts). But the
// *factory* function below runs once per incoming request, building a
// brand-new McpServer and registering fresh tool instances every time.
//
// Why this matters: the 2026-07-28 MCP spec removed protocol sessions
// entirely, so there is no "connection" a client keeps open. Any copy of
// this Worker, anywhere in Cloudflare's network, must be able to answer
// any request on its own. Nothing about one request — no variable, no
// counter, no cached value — may be kept in module-level (global) scope,
// because that state would leak between unrelated requests, or vanish
// before the next one arrives. Anything that truly needs to last between
// calls belongs in a store (KV, D1, Neon or a Durable Object), which later
// steps introduce.
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds a fresh MCP server and registers this step's tools on it.
 * Called by createMcpHandler for every request — never reused across
 * requests, so it is safe to build it from scratch each time.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet",
      description:
        "Return a short, friendly greeting for the given name. Use this when the user wants a greeting or wants to say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "name cannot be empty or whitespace-only")
          .max(100, "name must be 100 characters or fewer")
          .describe("The name of the person to greet."),
      }),
    },
    async ({ name }) => {
      return {
        content: [
          {
            type: "text",
            text: `Hello, ${name}! Welcome to Stockroom's MCP server.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get current time",
      description:
        "Return the current date and time, optionally in a specific IANA timezone (for example 'Asia/Karachi' or 'America/New_York'). Use this when the user asks what time or date it is. Defaults to UTC when no timezone is given.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1, "timezone cannot be empty or whitespace-only")
          .max(100, "timezone must be 100 characters or fewer")
          .optional()
          .describe(
            "An IANA timezone name, e.g. 'Asia/Karachi'. Omit for UTC.",
          ),
      }),
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      let formatted: string;
      try {
        formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `"${zone}" is not a recognized IANA timezone name.`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `The current time in ${zone} is ${formatted}.`,
          },
        ],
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
  fetch: handler,
} satisfies ExportedHandler;
