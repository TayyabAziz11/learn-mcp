// Step 06: production data tools on Neon.
//
// Builds on step 05's relational sales database and makes it
// production-ready: every tool reaches Postgres through Hyperdrive
// (never a direct connection string) via the least-privilege `app_user`
// role (db/migrations/0005_app_user_role.sql), and every query runs
// inside forTenant, which opens the connection, sets this request's
// tenant for row-level security to check (db/migrations/0006_row_level_security.sql),
// and commits or rolls back. The notes example's per-request caller
// context (CallerContext, callerStorage, getCaller) is unchanged — every
// tool below still scopes its query to getCaller().orgId, never to a
// company or user ID a tool argument could supply. Per AGENTS.md's
// multi-tenancy rules, no tool, resource or prompt ever takes a company
// or user ID as input.
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth, mcpResource, MISSING_BETTER_AUTH_SECRET } from "./auth";
import { consentPage, signInPage } from "./pages";
import { forTenant } from "./db";
import { describeSchema } from "./schema-info";
import {
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  runBusinessQuestion,
  runDesignComparison,
  listOrders,
  getSalesSummary,
  type BusinessQuestionName,
  type DesignComparisonName,
  type SalesSummaryGroupBy,
} from "./sales-queries";
import { createOrder, OrderValidationError } from "./orders";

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

// Zod's enum() needs a non-empty tuple of literal strings, not a plain
// string[] — these casts are safe because both objects are defined above
// with at least one key, and TypeScript can't infer that from
// Object.keys() on its own.
const businessQuestionNames = Object.keys(BUSINESS_QUESTIONS) as [
  BusinessQuestionName,
  ...BusinessQuestionName[],
];
const designComparisonNames = Object.keys(DESIGN_COMPARISONS) as [
  DesignComparisonName,
  ...DesignComparisonName[],
];

/**
 * Builds a fresh MCP server and registers this step's tools on it.
 * Called by createMcpHandler for every request — never reused across
 * requests, so it is safe to build it from scratch here.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database schema",
      description:
        "Describe the normalized sales database: every table (categories, products, customers, orders, order_items), its columns, primary key and foreign keys, plus how many rows your own company has in each. Use this when the user asks how the data is structured, what tables exist, or how the tables relate to each other.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            columns: z.array(
              z.object({
                name: z.string(),
                dataType: z.string(),
                nullable: z.boolean(),
              }),
            ),
            primaryKey: z.array(z.string()),
            foreignKeys: z.array(
              z.object({
                fromColumn: z.string(),
                toTable: z.string(),
                toColumn: z.string(),
              }),
            ),
            rowCount: z.number(),
          }),
        ),
      }),
      annotations: {
        title: "Describe the sales database schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const caller = getCaller();
      const tables = await forTenant(
        caller.env.HYPERDRIVE.connectionString,
        caller.orgId,
        (client) => describeSchema(client, caller.orgId),
      );
      const summary = tables
        .map((t) => {
          const fk = t.foreignKeys
            .map((f) => `${f.fromColumn} -> ${f.toTable}.${f.toColumn}`)
            .join(", ");
          return `${t.table} (${t.rowCount} rows): primary key (${t.primaryKey.join(", ")})${
            fk ? `, foreign keys: ${fk}` : ""
          }`;
        })
        .join("\n");
      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { tables },
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales business question",
      description:
        "Answer one of a fixed set of named sales questions by running a pre-written, parameterized query scoped to your own company. This never runs model-supplied SQL — pick the question whose description best matches what the user asked.\n\nAvailable questions:\n" +
        Object.entries(BUSINESS_QUESTIONS)
          .map(([name, q]) => `- ${name}: ${q.description}`)
          .join("\n"),
      inputSchema: z.object({
        question: z.enum(businessQuestionNames).describe("Which named business question to answer."),
      }),
      outputSchema: z.object({
        question: z.enum(businessQuestionNames),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        title: "Answer a sales business question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      const caller = getCaller();
      const rows = await forTenant(
        caller.env.HYPERDRIVE.connectionString,
        caller.orgId,
        (client) => runBusinessQuestion(client, question, caller.orgId),
      );
      return {
        content: [
          {
            type: "text",
            text:
              rows.length === 0
                ? `No data yet for "${question}".`
                : JSON.stringify(rows, null, 2),
          },
        ],
        structuredContent: { question, rows },
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet to the normalized design",
      description:
        "Run one named comparison against both the original flat spreadsheet and the normalized sales tables for your own company, and explain the anomaly the flat design causes. Use this when the user asks why the old spreadsheet behaved oddly (e.g. a customer having two different cities on file), or wants to see what normalizing the data actually fixed.\n\nAvailable comparisons:\n" +
        Object.entries(DESIGN_COMPARISONS)
          .map(([name, c]) => `- ${name}: ${c.description}`)
          .join("\n"),
      inputSchema: z.object({
        comparison: z.enum(designComparisonNames).describe("Which named comparison to run."),
      }),
      outputSchema: z.object({
        comparison: z.enum(designComparisonNames),
        explanation: z.string(),
        flat: z.array(z.record(z.string(), z.unknown())),
        normalized: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        title: "Compare the flat spreadsheet to the normalized design",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      const caller = getCaller();
      const { flat, normalized } = await forTenant(
        caller.env.HYPERDRIVE.connectionString,
        caller.orgId,
        (client) => runDesignComparison(client, comparison, caller.orgId),
      );
      const explanation = DESIGN_COMPARISONS[comparison].explanation;
      return {
        content: [
          {
            type: "text",
            text: `${explanation}\n\nFlat spreadsheet:\n${JSON.stringify(flat, null, 2)}\n\nNormalized tables:\n${JSON.stringify(normalized, null, 2)}`,
          },
        ],
        structuredContent: { comparison, explanation, flat, normalized },
      };
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List your own company's orders, optionally filtered by date range, customer id or product id, newest first. Returns a page of up to 20 orders and a cursor for the next page (pass it back as `cursor` to continue). Use this when the user wants to browse or search individual orders, rather than a total or a ranking (use answer_business_question or get_sales_summary for those).",
      inputSchema: z.object({
        fromDate: z.iso.date().optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
        toDate: z.iso.date().optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
        customerId: z.uuid().optional().describe("Only orders for this customer."),
        productId: z.uuid().optional().describe("Only orders that include this product."),
        cursor: z
          .string()
          .optional()
          .describe("The nextCursor from a previous call, to fetch the next page."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            orderId: z.string(),
            orderDate: z.string(),
            customerId: z.uuid().describe("Pass this as create_order's customerId to reorder for this customer."),
            customer: z.string(),
            products: z
              .array(z.object({ productId: z.uuid(), name: z.string() }))
              .describe("Pass a productId as a create_order line item's productId."),
            total: z.string(),
          }),
        ),
        nextCursor: z.string().nullable(),
      }),
      annotations: {
        title: "List orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ fromDate, toDate, customerId, productId, cursor }) => {
      const caller = getCaller();
      const { orders, nextCursor } = await forTenant(
        caller.env.HYPERDRIVE.connectionString,
        caller.orgId,
        (client) =>
          listOrders(client, caller.orgId, { fromDate, toDate, customerId, productId }, cursor),
      );
      return {
        content: [
          {
            type: "text",
            text:
              orders.length === 0
                ? "No matching orders."
                : orders
                    .map(
                      (o) =>
                        `${o.orderId} (${o.orderDate}) ${o.customer} [customerId: ${o.customerId}]: ${o.total}\n` +
                        `  items: ${o.products.map((p) => `${p.name} [productId: ${p.productId}]`).join(", ")}`,
                    )
                    .join("\n") +
                  (nextCursor ? `\n\nMore available — pass cursor "${nextCursor}" for the next page.` : ""),
          },
        ],
        structuredContent: { orders, nextCursor },
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Total revenue for your own company, grouped by month, product or customer. Use this for a ranking or breakdown; use list_orders to browse individual orders, or answer_business_question for a fixed set of other common questions.",
      inputSchema: z.object({
        groupBy: z.enum(["month", "product", "customer"]).describe("How to group the revenue totals."),
      }),
      outputSchema: z.object({
        groupBy: z.enum(["month", "product", "customer"]),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        title: "Get a sales summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy }) => {
      const caller = getCaller();
      const rows = await forTenant(
        caller.env.HYPERDRIVE.connectionString,
        caller.orgId,
        (client) => getSalesSummary(client, caller.orgId, groupBy as SalesSummaryGroupBy),
      );
      return {
        content: [
          {
            type: "text",
            text: rows.length === 0 ? `No data yet, grouped by ${groupBy}.` : JSON.stringify(rows, null, 2),
          },
        ],
        structuredContent: { groupBy, rows },
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Place a new order for your own company: a customer id and one or more line items (product id and quantity). Prices are copied from the product catalog at the moment the order is placed, so a later catalog price change never rewrites this order's total. Validates the customer and every product belong to your company before writing anything.",
      inputSchema: z.object({
        customerId: z.uuid().describe("The customer placing the order."),
        lineItems: z
          .array(
            z.object({
              productId: z.uuid().describe("The product being ordered."),
              quantity: z.number().int().positive().describe("How many units."),
            }),
          )
          .min(1)
          .describe("At least one line item."),
      }),
      outputSchema: z.object({
        orderId: z.string(),
        orderDate: z.string(),
        total: z.string(),
      }),
      annotations: {
        title: "Create an order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, lineItems }) => {
      const caller = getCaller();
      try {
        const order = await forTenant(
          caller.env.HYPERDRIVE.connectionString,
          caller.orgId,
          (client) => createOrder(client, caller.orgId, customerId, lineItems),
        );
        return {
          content: [
            {
              type: "text",
              text: `Order ${order.orderId} placed for ${order.total} on ${order.orderDate}.`,
            },
          ],
          structuredContent: order,
        };
      } catch (err) {
        if (err instanceof OrderValidationError) {
          // A clear, recoverable error the model can relay, not a thrown
          // exception — e.g. an unknown customer/product id or a bad
          // quantity, all of which are caller mistakes, not server bugs.
          return {
            content: [{ type: "text", text: `400: ${err.message}` }],
            isError: true,
          };
        }
        throw err;
      }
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

  return server;
}

// Created once, at module scope, when the Worker starts. The handler
// object itself holds no per-request data: it calls createServer() fresh
// for every request that reaches /mcp.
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
