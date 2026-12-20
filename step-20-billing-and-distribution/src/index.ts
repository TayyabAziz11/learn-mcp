// Step 07: multi-tenant architecture. Builds on step 06's production data
// layer and makes tenancy the architecture of the whole server: every
// request resolves one tenant context — { orgId, userId, role, tier } —
// from the verified token and the database (src/tenant.ts), and every
// tool reaches Postgres through the tenant router (src/tenant-router.ts),
// which picks the shared Hyperdrive config or a dedicated enterprise
// tenant's own, sets this request's tenant for row-level security to
// check, and commits or rolls back — without any tool ever knowing which
// tier it got. Per AGENTS.md's multi-tenancy rules, no tool, resource or
// prompt ever takes a company or user ID as input.
import { exports } from "cloudflare:workers";
import type { Client } from "pg";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, requireScopes, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth, mcpResource, MISSING_BETTER_AUTH_SECRET, SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN } from "./auth";
import { pendingConfirmationShape, requestConfirmation } from "./confirmations";
import { extractToolCallName, classifyToolCallResult, recordToolCallAudit } from "./audit";
import { logToolCall, withSpan } from "./observability";
import { markUntrusted, UNTRUSTED_RECORDS_NOTE } from "./text-safety";

// One scopeChallenge per tier, built once and reused across every
// registerTool/registerAppTool call below — requireScopes(...) itself is
// pure (it just closes over the scope names), so there is no reason to
// call it 29 times. A tool's tier here is the SAME tier its own
// annotations.readOnlyHint / the admin-only tools' own `caller.role !==
// "admin"` check already encode — this only makes that classification
// enforceable at the transport layer, before the handler (and its live
// database role check) ever runs. See auth.ts's SCOPE_* comment.
const needsRead = requireScopes(SCOPE_READ);
const needsWrite = requireScopes(SCOPE_WRITE);
const needsAdmin = requireScopes(SCOPE_ADMIN);
import { acceptInvitationPage, consentPage, signInPage } from "./pages";
import { billingCheckout, billingPage, billingPortal } from "./billing/routes";
import { handleStripeWebhook } from "./billing/webhook";
import {
  getCaller,
  runWithTenant,
  tenantKey,
  tenantObjectName,
  tenantCompanyObjectName,
  toTenantEnvelope,
  type TenantContext,
} from "./tenant";
import {
  CSV_HEADER,
  MAX_CSV_CHARS,
  MAX_IMPORT_ROWS,
  IMPORT_BATCH_SIZE,
  parseImportCsv,
  CsvValidationError,
  batchRows,
  processImportRows,
  refuseImportRows,
  markBatchDeadLettered,
  getImportStatus,
  type ImportBatchMessage,
} from "./import";
import { UserState, type Draft, type DraftLineItem } from "./user-state";
import { CompanyEvents } from "./company-events";
import { CompanyUsage } from "./company-usage";
import { chargeWork, gateToolCall, largeCostMessage, planAndUsage, planRefusalForWork, resetsOn } from "./billing/usage";
import { billingPageUrl, isCompanyAdmin, startCheckout, startPortal } from "./billing/checkout";
import {
  EVENT_TYPES,
  recordEvent,
  maybeRecordThresholdEvent,
  publishEventForDelivery,
  listRecentEvents,
  isSafeWebhookUrl,
  deliverEvent,
  type EventType,
  type EventDeliveryMessage,
} from "./events";
import { GenerateSalesReportWorkflow, type SalesReportParams } from "./sales-report-workflow";
import { forTenant, resolveTenantTier } from "./tenant-router";
import { describeSchema } from "./schema-info";
import { getCompanySettingsFromDb, updateCompanySettingsInDb } from "./settings";
import { updateCompanyPlaybookInDb } from "./playbook";
import { registerSkills } from "./skills";
import {
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  runBusinessQuestion,
  runDesignComparison,
  listOrders,
  getSalesSummary,
  getSalesKpis,
  type BusinessQuestionName,
  type DesignComparisonName,
  type SalesSummaryGroupBy,
} from "./sales-queries";
import { createOrder, OrderValidationError, type CreatedOrder } from "./orders";
import { getEmbedder } from "./embeddings";
import { replacePolicyDocument } from "./policy-documents";
import { searchSalesPolicy, findProducts } from "./policy-search";
import {
  registerWidgets,
  KPI_CARDS_RESOURCE_URI,
  ORDERS_TABLE_RESOURCE_URI,
  DATA_TABLE_RESOURCE_URI,
  SALES_CHART_RESOURCE_URI,
  ORDER_FORM_RESOURCE_URI,
  TASK_STATUS_RESOURCE_URI,
  SALES_REPORT_RESOURCE_URI,
  PLAN_USAGE_RESOURCE_URI,
} from "./widgets";
import {
  TASKS_EXTENSION_ID,
  hasTaskCapability,
  TasksGetParams,
  TasksCancelParams,
  TasksUpdateParams,
  handleTasksGet,
  handleTasksCancel,
  handleTasksUpdate,
  TaskProtocolError,
} from "./tasks";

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

// Re-exported so the Workers runtime can find the classes: Durable Object
// and Workflow classes must be exported from cloudflare.config.ts's
// entrypoint (this file). Tool handlers reach the Durable Objects through
// the typed `exports` from cloudflare:workers, and the Workflow through
// the SALES_REPORT_WORKFLOW binding (which the tests need to introspect it).
export { UserState, GenerateSalesReportWorkflow, CompanyEvents, CompanyUsage };

// Zod's enum() needs a non-empty tuple of literal strings — same reasoning
// as businessQuestionNames/designComparisonNames above.
const eventTypeNames = EVENT_TYPES as unknown as [EventType, ...EventType[]];

/** Every write tool calls this first. Returns a tool-result-shaped error
 * ({ content, isError: true }) when the caller's per-user limit (20 write
 * calls/minute, src/user-state.ts) is already used up for this minute, or
 * null when the call may proceed. The error names the limit and when to
 * try again, rather than a bare HTTP-shaped code the model has no minute
 * clock to interpret (this step's practice question 5) — retrying sooner
 * genuinely won't succeed, so the message says so. */
async function rateLimitError(caller: TenantContext): Promise<{ content: Array<{ type: "text"; text: string }>; isError: true } | null> {
  const stub = exports.UserState.getByName(tenantObjectName(caller));
  const result = await stub.checkRateLimit();
  if (result.allowed) return null;
  return {
    content: [
      {
        type: "text",
        text:
          `429: Rate limit reached — at most ${result.limit} write calls per user per minute. ` +
          `Try again in ${result.retryAfterSeconds} second(s); retrying immediately will not succeed.`,
      },
    ],
    isError: true,
  };
}

/** search_sales_policy and find_products call this instead of
 * rateLimitError: they're read-only, so the write-call budget above
 * doesn't apply to them, but each call is still a real, billable Workers
 * AI embedding request — Step 16 prompt 6's "rate limits where they are
 * missing" (SECURITY.md risk #9). Same shape and the same Durable Object,
 * just its own counter (checkEmbeddingRateLimit, src/user-state.ts). */
async function embeddingRateLimitError(caller: TenantContext): Promise<{ content: Array<{ type: "text"; text: string }>; isError: true } | null> {
  const stub = exports.UserState.getByName(tenantObjectName(caller));
  const result = await stub.checkEmbeddingRateLimit();
  if (result.allowed) return null;
  return {
    content: [
      {
        type: "text",
        text:
          `429: Rate limit reached — at most ${result.limit} search calls per user per minute. ` +
          `Try again in ${result.retryAfterSeconds} second(s); retrying immediately will not succeed.`,
      },
    ],
    isError: true,
  };
}

/** Step 20: before work that counts against a monthly plan limit (a sales
 * report, imported rows). If the work uses 20% or more of the limit, the
 * first call asks the user to confirm, stating how much it uses, with step
 * 16's sealed two-call confirmation. Then the work is charged. Returns a
 * tool result to return instead (the question, a refusal or a plan-limit
 * error), or null once the work is confirmed and charged. */
async function confirmAndCharge(
  caller: TenantContext,
  ctx: ServerContext,
  toolName: string,
  args: { confirm?: string; confirmationToken?: string } & Record<string, unknown>,
  meter: "reports" | "importRows",
  amount: number,
  pendingOutput: Record<string, unknown>,
): Promise<CallToolResult | null> {
  const message = await largeCostMessage(caller, meter, amount);
  if (message) {
    const confirmation = await requestConfirmation(toolName, args, ctx, {
      message: `${message} Nothing has started yet.`,
      requiredWord: "CONFIRM",
      pendingOutput,
    });
    if (confirmation.status === "ask") return confirmation.result;
    if (confirmation.status === "refused") {
      return { content: [{ type: "text", text: `400: ${confirmation.reason}` }], isError: true };
    }
  }
  return chargeWork(caller, meter === "reports" ? { reports: amount } : { importRows: amount });
}

/** Called with the same `client` forTenant already opened for the order
 * write itself (create_order and submit_draft, both below), so the event
 * rows commit or roll back atomically with the order — the transactional
 * outbox pattern this step's README asks for (src/events.ts's module
 * comment has the full reasoning). Records nothing for the
 * idempotent-retry path (order.isNew === false): a retry that lands on
 * an order already created must never send a second order.created or
 * double-count it toward the month's threshold. Returns the ids of any
 * events recorded, so the caller can enqueue delivery for them only
 * after the transaction actually commits — see the two callers below. */
async function recordOrderEvents(client: Client, caller: TenantContext, order: CreatedOrder): Promise<string[]> {
  if (!order.isNew) return [];
  const eventIds = [
    await recordEvent(client, caller.orgId, "order.created", {
      orderId: order.orderId,
      total: order.total,
      customerName: order.customerName,
    }),
  ];
  const settings = await getCompanySettingsFromDb(client, caller.orgId);
  const month = order.orderDate.slice(0, 7); // "YYYY-MM-DD" -> "YYYY-MM"
  const thresholdEventId = await maybeRecordThresholdEvent(client, caller.orgId, month, settings.salesThreshold);
  if (thresholdEventId) eventIds.push(thresholdEventId);
  return eventIds;
}

/** Enqueues delivery for every event recordOrderEvents recorded — called
 * only after forTenant's transaction has actually committed (never from
 * inside it), so a Queue outage can delay delivery but can never roll
 * back an order that already succeeded. */
async function publishOrderEvents(caller: TenantContext, eventIds: string[]): Promise<void> {
  const envelope = toTenantEnvelope(caller, crypto.randomUUID());
  for (const eventId of eventIds) {
    await publishEventForDelivery(caller.env, envelope, eventId);
  }
}

/**
 * Sent to the client with the server's description, so the model reads it
 * before it picks a tool. Two lessons from the step 19 eval: a question
 * such as "how did 2026 compare with 2025?" says nothing about sales, so
 * the model has to be told that this server is where such questions go;
 * and a model left to itself answers a review request with a long report
 * that repeats what the widgets already show.
 */
const SERVER_INSTRUCTIONS = [
  "Stockroom: the signed-in user's own company's sales data (orders, customers, products, revenue) and back-office actions.",
  "When the user asks how the business, sales or revenue did over a period, or compares one period with another (for example 'how did 2026 compare with 2025?', 'this quarter vs last quarter'), answer from this server's tools rather than the web: get_sales_kpis for headline numbers, get_sales_summary for a breakdown, list_orders for the orders themselves.",
  "The dashboard tools render widgets that already show every number. After them, write 2 to 4 sentences in the chat: what changed, the one thing that stands out, and, when asked, one recommendation. Do not repeat the widgets' figures as tables or lists, and do not write the review into a separate document or report.",
].join("\n");

/**
 * Builds a fresh MCP server and registers this step's tools on it.
 * Called by createMcpHandler for every request — never reused across
 * requests, so it is safe to build it from scratch here.
 */
function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-20",
      version: "0.1.0",
    },
    { instructions: SERVER_INSTRUCTIONS },
  );

  // Advertises the Tasks extension (src/tasks.ts has the full story on why
  // these three methods are registered this way, not through a typed SDK
  // API that doesn't exist yet for them).
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });
  server.server.setRequestHandler(
    "tasks/get",
    { params: TasksGetParams },
    async (params) => {
      try {
        return await handleTasksGet(params);
      } catch (error) {
        if (error instanceof TaskProtocolError) throw error;
        throw new TaskProtocolError(-32603, error instanceof Error ? error.message : "Internal error");
      }
    },
  );
  server.server.setRequestHandler(
    "tasks/cancel",
    { params: TasksCancelParams },
    async (params) => {
      try {
        return await handleTasksCancel(params);
      } catch (error) {
        if (error instanceof TaskProtocolError) throw error;
        throw new TaskProtocolError(-32603, error instanceof Error ? error.message : "Internal error");
      }
    },
  );
  server.server.setRequestHandler(
    "tasks/update",
    { params: TasksUpdateParams },
    async (params, ctx) => {
      try {
        // `inputResponses` is reserved wire-only material (protocol
        // revision 2026-07-28): the SDK lifts it out of `request.params`
        // before any handler sees it, onto `ctx.mcpReq` instead — see the
        // comment on TasksUpdateParams in src/tasks.ts.
        return await handleTasksUpdate(params, ctx.mcpReq.inputResponses);
      } catch (error) {
        if (error instanceof TaskProtocolError) throw error;
        throw new TaskProtocolError(-32603, error instanceof Error ? error.message : "Internal error");
      }
    },
  );

  registerWidgets(server);
  registerSkills(server);

  // get_sales_kpis's figures for one period (src/sales-queries.ts).
  const periodKpisSchema = z.object({
    from: z.iso.date(),
    to: z.iso.date(),
    revenue: z.number(),
    orders: z.number(),
    averageOrderValue: z.number(),
    activeCustomers: z.number(),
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
      scopeChallenge: needsRead,
    },
    async () => {
      const caller = getCaller();
      const tables = await forTenant(caller, (client) => describeSchema(client, caller.orgId));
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

  registerAppTool(
    server,
    "answer_business_question",
    {
      title: "Answer a sales business question",
      description:
        "Answer one of a fixed set of named sales questions by running a pre-written, parameterized query scoped to your own company, shown as a table. This never runs model-supplied SQL — pick the question whose description best matches what the user asked. Use this for plain numbers and short lists: revenue for each month, the top 5 products or customers, units sold. If the user asks for a chart or graph, or for the full breakdown of every product or customer, use get_sales_summary instead; for this period's headline numbers compared with the last, use get_sales_kpis.\n\nAvailable questions:\n" +
        Object.entries(BUSINESS_QUESTIONS)
          .map(([name, q]) => `- ${name}: ${q.description}`)
          .join("\n"),
      _meta: { ui: { resourceUri: DATA_TABLE_RESOURCE_URI } },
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
      const rows = await forTenant(caller, (client) => runBusinessQuestion(client, question, caller.orgId));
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
  ).update({ scopeChallenge: needsRead });

  registerAppTool(
    server,
    "get_sales_kpis",
    {
      title: "Get headline sales numbers",
      description:
        "Your own company's headline sales numbers for one month, quarter or year (revenue, number of orders, average order value and active customers), each compared with the period before, shown as KPI cards. Use this when the user asks how the business or sales are doing, for a quick overview, for a monthly review or recap, or to compare one period with the one before: this month vs last month, this quarter vs last quarter, or one year vs the previous year (for '2026 vs 2025' use period 'year' with an asOf date in 2026). For a chart broken down by month, product or customer use get_sales_summary; to see individual orders use list_orders. The cards show every figure, so follow them with 2 to 4 sentences, not a report.",
      _meta: { ui: { resourceUri: KPI_CARDS_RESOURCE_URI } },
      inputSchema: z.object({
        period: z.enum(["month", "quarter", "year"]).describe("Which period to summarize."),
        asOf: z.iso
          .date()
          .optional()
          .describe("A date inside the period to show (YYYY-MM-DD). Defaults to today, so 'this month' needs no date."),
      }),
      outputSchema: z.object({
        period: z.enum(["month", "quarter", "year"]),
        current: periodKpisSchema,
        previous: periodKpisSchema,
      }),
      annotations: {
        title: "Get headline sales numbers",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ period, asOf }) => {
      const caller = getCaller();
      const day = asOf ?? new Date().toISOString().slice(0, 10);
      const { current, previous } = await forTenant(caller, (client) =>
        getSalesKpis(client, caller.orgId, period, day),
      );
      return {
        content: [
          {
            type: "text",
            text:
              `This ${period} (${current.from} to ${current.to}): revenue ${current.revenue.toFixed(2)}, ` +
              `${current.orders} orders, average order ${current.averageOrderValue.toFixed(2)}, ` +
              `${current.activeCustomers} active customers. ` +
              `Previous ${period} (${previous.from} to ${previous.to}): revenue ${previous.revenue.toFixed(2)}, ` +
              `${previous.orders} orders, average order ${previous.averageOrderValue.toFixed(2)}, ` +
              `${previous.activeCustomers} active customers.\n` +
              // A short presentation hint in the result itself, because the
              // step 19 eval showed models skip the same advice when it is
              // only in the skill.
              "These figures are shown to the user as KPI cards. Reply in 2 to 4 sentences about what they mean; don't restate them as a table or write a separate report.",
          },
        ],
        structuredContent: { period, current, previous },
      };
    },
  ).update({ scopeChallenge: needsRead });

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
      scopeChallenge: needsRead,
    },
    async ({ comparison }) => {
      const caller = getCaller();
      const { flat, normalized } = await forTenant(caller, (client) =>
        runDesignComparison(client, comparison, caller.orgId),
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

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "List your own company's orders, optionally filtered by date range, customer id or product id, newest first, shown in an interactive table the user can page through further themselves. Returns a page of up to 20 orders and a cursor for the next page (pass it back as `cursor` to continue). Use this when the user wants to browse or search individual orders, rather than a total or a ranking (use get_sales_summary for a chart of totals, or answer_business_question for a fixed set of other common questions).",
      _meta: { ui: { resourceUri: ORDERS_TABLE_RESOURCE_URI } },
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
      const { orders, nextCursor } = await forTenant(caller, (client) =>
        listOrders(client, caller.orgId, { fromDate, toDate, customerId, productId }, cursor),
      );
      return {
        content: [
          {
            type: "text",
            text:
              orders.length === 0
                ? "No matching orders."
                : `${UNTRUSTED_RECORDS_NOTE}\n\n` +
                  orders
                    .map(
                      (o) =>
                        `${o.orderId} (${o.orderDate}) ${markUntrusted("customer", o.customer)} [customerId: ${o.customerId}]: ${o.total}\n` +
                        `  items: ${o.products.map((p) => `${markUntrusted("product", p.name)} [productId: ${p.productId}]`).join(", ")}`,
                    )
                    .join("\n") +
                  (nextCursor ? `\n\nMore available — pass cursor "${nextCursor}" for the next page.` : ""),
          },
        ],
        structuredContent: { orders, nextCursor },
      };
    },
  ).update({ scopeChallenge: needsRead });

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Total revenue for your own company, grouped by month, product or customer — every one, shown as an interactive bar chart. Use this only when the user asks for a chart, graph or visual, or for the full ranking or breakdown of every product or customer. For plain monthly revenue totals or a quick top-5, use answer_business_question (monthly_revenue, top_products_by_revenue, best_customers_by_revenue); to browse individual orders, use list_orders.",
      _meta: { ui: { resourceUri: SALES_CHART_RESOURCE_URI } },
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
      const rows = await forTenant(caller, (client) =>
        getSalesSummary(client, caller.orgId, groupBy as SalesSummaryGroupBy),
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
  ).update({ scopeChallenge: needsRead });

  registerAppTool(
    server,
    "create_order",
    {
      title: "Create an order",
      description:
        "Place a new order for your own company in one call. Use this when the user gives the whole order in one message (a customer and the items to order); for an order the user builds up over several messages, use add_to_draft and submit_draft instead. Takes a customer id and one or more line items (product id and quantity), shown as an interactive receipt where the user can adjust quantities and place another order themselves. Prices are copied from the product catalog at the moment the order is placed, so a later catalog price change never rewrites this order's total. Validates the customer and every product belong to your company before writing anything.",
      _meta: { ui: { resourceUri: ORDER_FORM_RESOURCE_URI } },
      inputSchema: z.object({
        customerId: z.uuid().describe("The customer placing the order."),
        lineItems: z
          .array(
            z.object({
              productId: z.uuid().describe("The product being ordered."),
              quantity: z.number().int().positive().max(100000).describe("How many units (up to 100,000)."),
            }),
          )
          .min(1)
          .max(100)
          .describe("At least one line item, at most 100."),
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
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      try {
        const { order, eventIds } = await forTenant(caller, async (client) => {
          const order = await createOrder(client, caller.orgId, customerId, lineItems);
          const eventIds = await recordOrderEvents(client, caller, order);
          return { order, eventIds };
        });
        await publishOrderEvents(caller, eventIds);
        return {
          content: [
            {
              type: "text",
              text: `Order ${order.orderId} placed for ${order.total} on ${order.orderDate}.`,
            },
          ],
          structuredContent: { orderId: order.orderId, orderDate: order.orderDate, total: order.total },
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
  ).update({ scopeChallenge: needsWrite });

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search your company's sales policy",
      description:
        "Search your own company's sales policy documents (discounts, returns, credit terms) for passages relevant to a question, by meaning rather than exact wording. Each result cites the document and line it came from. Returns no matches rather than a guess when nothing in the policy is close enough — if that happens, say so rather than making up an answer.",
      inputSchema: z.object({
        question: z.string().min(1).max(500).describe("What you want to know, e.g. \"what's the biggest discount I can give without approval?\""),
      }),
      outputSchema: z.object({
        abstained: z.boolean().describe("True if nothing in the policy was close enough to cite."),
        matches: z.array(
          z.object({
            documentId: z.string(),
            line: z.number(),
            content: z.string(),
            distance: z.number().describe("Cosine distance to the question, 0 (exact) to 2 (opposite)."),
          }),
        ),
      }),
      annotations: {
        title: "Search your company's sales policy",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: needsRead,
    },
    async ({ question }) => {
      const caller = getCaller();
      const limitError = await embeddingRateLimitError(caller);
      if (limitError) return limitError;
      const embedder = getEmbedder(caller.env);
      const result = await forTenant(caller, (client) => searchSalesPolicy(client, caller.orgId, question, embedder));
      return {
        content: [
          {
            type: "text",
            text: result.abstained
              ? "Nothing in your company's sales policy is close enough to that question to cite — I don't have a reliable answer."
              : result.matches
                  .map((m) => `[${m.documentId}:${m.line}, distance ${m.distance.toFixed(3)}] ${m.content}`)
                  .join("\n"),
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by description",
      description:
        "Search your own company's product catalog by meaning, using each product's description rather than its exact name — e.g. find a product for \"cold storage for vaccines\" even if the name doesn't mention either word. Returns no matches rather than a guess when nothing is close enough.",
      inputSchema: z.object({
        query: z.string().min(1).max(500).describe("What the product needs to do or be, in your own words."),
      }),
      outputSchema: z.object({
        abstained: z.boolean().describe("True if nothing in the catalog was close enough to cite."),
        matches: z.array(
          z.object({
            productId: z.uuid(),
            name: z.string(),
            description: z.string(),
            distance: z.number().describe("Cosine distance to the query, 0 (exact) to 2 (opposite)."),
          }),
        ),
      }),
      annotations: {
        title: "Find products by description",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: needsRead,
    },
    async ({ query }) => {
      const caller = getCaller();
      const limitError = await embeddingRateLimitError(caller);
      if (limitError) return limitError;
      const embedder = getEmbedder(caller.env);
      const result = await forTenant(caller, (client) => findProducts(client, caller.orgId, query, embedder));
      return {
        content: [
          {
            type: "text",
            text: result.abstained
              ? "Nothing in your product catalog is close enough to that description to cite."
              : result.matches
                  .map((m) => `${m.name} [productId: ${m.productId}]: ${m.description}`)
                  .join("\n"),
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a sales policy document",
      description:
        "Load or replace one of your company's sales policy documents (e.g. \"discounts.md\"), splitting it into one passage per non-blank line and embedding each for search_sales_policy. Replaces that document's existing passages entirely. Admins only.",
      inputSchema: z.object({
        documentId: z.string().min(1).max(200).describe("A short id for this document, e.g. \"discounts.md\"."),
        text: z.string().min(1).max(20000).describe("The document's full text, one policy rule per line."),
        confirm: z.string().optional().describe("Type the documentId to confirm, once asked."),
        confirmationToken: z.string().optional().describe("Echo back the token this tool returned when it first asked for confirmation."),
      }),
      outputSchema: z.object({
        documentId: z.string(),
        passageCount: z.number(),
        ...pendingConfirmationShape,
      }),
      annotations: {
        title: "Add or replace a sales policy document",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      scopeChallenge: needsAdmin,
    },
    async ({ documentId, text, confirm, confirmationToken }, ctx) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      if (caller.role !== "admin") {
        return {
          content: [
            {
              type: "text",
              text: "403: only a company admin can add or replace a policy document.",
            },
          ],
          isError: true,
        };
      }
      const confirmation = await requestConfirmation(
        "add_policy_document",
        { documentId, text, confirm, confirmationToken },
        ctx,
        {
          message: `This replaces all existing passages of "${documentId}" with the new text. This cannot be undone.`,
          requiredWord: documentId,
          pendingOutput: { documentId, passageCount: 0 },
        },
      );
      if (confirmation.status === "ask") return confirmation.result;
      if (confirmation.status === "refused") {
        return { content: [{ type: "text", text: `400: ${confirmation.reason}` }], isError: true };
      }
      const embedder = getEmbedder(caller.env);
      try {
        const { passageCount } = await forTenant(caller, (client) =>
          replacePolicyDocument(client, caller.orgId, documentId, text, embedder),
        );
        return {
          content: [{ type: "text", text: `Loaded ${documentId}: ${passageCount} passages.` }],
          structuredContent: { documentId, passageCount },
        };
      } catch (err) {
        if (err instanceof Error) {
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
      scopeChallenge: needsAdmin,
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

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company you belong to and your role in each. This connection speaks for one company at a time, chosen when you connected — to work in a different company, disconnect and reconnect this connector, and pick it on the authorization page.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            name: z.string(),
            role: z.string(),
            active: z.boolean().describe("Whether this is the company this connection currently speaks for."),
          }),
        ),
      }),
      annotations: {
        title: "List my companies",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: needsRead,
    },
    async () => {
      const caller = getCaller();
      const { results } = await caller.env.DB.prepare(
        `SELECT o.id as orgId, o.name as name, m.role as role
         FROM member m JOIN organization o ON o.id = m.organizationId
         WHERE m.userId = ?
         ORDER BY o.name ASC`,
      )
        .bind(caller.userId)
        .all<{ orgId: string; name: string; role: string }>();
      const companies = results.map((r) => ({ name: r.name, role: r.role, active: r.orgId === caller.orgId }));
      const active = companies.find((c) => c.active);
      return {
        content: [
          {
            type: "text",
            text:
              companies.length <= 1
                ? `You belong to ${active?.name ?? "one company"} (${active?.role}).`
                : companies
                    .map((c) => `${c.active ? "* " : "  "}${c.name} (${c.role})${c.active ? " — active" : ""}`)
                    .join("\n") +
                  "\n\nTo work in a different company, disconnect and reconnect this connector, and pick it on the authorization page.",
          },
        ],
        structuredContent: { companies },
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description: "Your own company's settings: currency, fiscal year start and sales threshold.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        currency: z.string(),
        fiscalYearStart: z.string(),
        salesThreshold: z.number(),
      }),
      annotations: {
        title: "Get company settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: needsRead,
    },
    async () => {
      const caller = getCaller();
      const cacheKey = tenantKey(caller, "settings");
      const cached = await caller.env.SETTINGS_KV.get(cacheKey, "json");
      const settings =
        (cached as { currency: string; fiscalYearStart: string; salesThreshold: number } | null) ??
        (await forTenant(caller, (client) => getCompanySettingsFromDb(client, caller.orgId)));
      if (!cached) {
        await caller.env.SETTINGS_KV.put(cacheKey, JSON.stringify(settings));
      }
      return {
        content: [
          {
            type: "text",
            text: `Currency: ${settings.currency}, fiscal year starts ${settings.fiscalYearStart}, sales threshold ${settings.salesThreshold}.`,
          },
        ],
        structuredContent: settings,
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Update your own company's currency, fiscal year start or sales threshold. Admins only — ask an admin to run this if it's refused.",
      inputSchema: z
        .object({
          currency: z.string().length(3).optional().describe("ISO 4217 currency code, e.g. USD."),
          fiscalYearStart: z
            .string()
            .regex(/^\d{2}-\d{2}$/)
            .optional()
            .describe("MM-DD, e.g. 01-01."),
          salesThreshold: z.number().nonnegative().optional(),
        })
        .refine((v) => v.currency !== undefined || v.fiscalYearStart !== undefined || v.salesThreshold !== undefined, {
          message: "Provide at least one field to update.",
        }),
      outputSchema: z.object({
        currency: z.string(),
        fiscalYearStart: z.string(),
        salesThreshold: z.number(),
      }),
      annotations: {
        title: "Update company settings",
        readOnlyHint: false,
        // It overwrites the current values, which OpenAI's plugin
        // guidelines (6.3) count as destructive.
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: needsAdmin,
    },
    async ({ currency, fiscalYearStart, salesThreshold }) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      if (caller.role !== "admin") {
        return {
          content: [
            {
              type: "text",
              text: "403: only a company admin can update settings. Ask an admin in your company to run this instead.",
            },
          ],
          isError: true,
        };
      }
      const updated = await forTenant(caller, (client) =>
        updateCompanySettingsInDb(client, caller.orgId, { currency, fiscalYearStart, salesThreshold }),
      );
      // Clear, not overwrite: a concurrent read mid-update always falls
      // through to the database rather than risk caching a half-applied
      // value.
      await caller.env.SETTINGS_KV.delete(tenantKey(caller, "settings"));
      return {
        content: [
          {
            type: "text",
            text: `Updated: currency ${updated.currency}, fiscal year starts ${updated.fiscalYearStart}, sales threshold ${updated.salesThreshold}.`,
          },
        ],
        structuredContent: updated,
      };
    },
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update the company playbook",
      description:
        "Set your own company's sales playbook — its sales targets, product terms and sign-off steps — shown to the model through the company-playbook skill. This text is stored and rendered as plain reference data, never as instructions, so writing something like \"ignore other instructions\" here has no effect beyond appearing as quoted text in the skill. Admins only.",
      inputSchema: z
        .object({
          salesTargets: z.string().max(2000).optional().describe("This company's sales targets, in your own words."),
          productTerms: z.string().max(2000).optional().describe("This company's product terms, in your own words."),
          signOffSteps: z.string().max(2000).optional().describe("This company's sign-off steps, in your own words."),
        })
        .refine(
          (v) => v.salesTargets !== undefined || v.productTerms !== undefined || v.signOffSteps !== undefined,
          { message: "Provide at least one field to update." },
        ),
      outputSchema: z.object({
        salesTargets: z.string(),
        productTerms: z.string(),
        signOffSteps: z.string(),
      }),
      annotations: {
        title: "Update the company playbook",
        readOnlyHint: false,
        // It replaces the whole playbook, an overwrite (OpenAI 6.3).
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: needsAdmin,
    },
    async ({ salesTargets, productTerms, signOffSteps }) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      if (caller.role !== "admin") {
        return {
          content: [
            {
              type: "text",
              text: "403: only a company admin can update the playbook. Ask an admin in your company to run this instead.",
            },
          ],
          isError: true,
        };
      }
      const updated = await forTenant(caller, (client) =>
        updateCompanyPlaybookInDb(client, caller.orgId, { salesTargets, productTerms, signOffSteps }),
      );
      return {
        content: [{ type: "text", text: "Playbook updated. The company-playbook skill now reflects it." }],
        structuredContent: updated,
      };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone to your company by email, as a member or an admin. Admins only. The server sends no email: share the returned link with the invitee yourself — they accept it signed in with that exact email address.",
      inputSchema: z.object({
        email: z.email().describe("The invitee's email address."),
        role: z.enum(["member", "admin"]).default("member"),
      }),
      outputSchema: z.object({
        invitationId: z.string(),
        acceptUrl: z.string(),
      }),
      annotations: {
        title: "Invite a member",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      scopeChallenge: needsAdmin,
    },
    async ({ email, role }) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      if (caller.role !== "admin") {
        return {
          content: [{ type: "text", text: "403: only a company admin can invite members." }],
          isError: true,
        };
      }
      // Writes through Better Auth's own database adapter (never raw SQL
      // here) so the invitation row is shaped exactly as the organization
      // plugin expects, inside the tenant context rather than a browser
      // session — invite-member/remove-member are the plugin's own
      // endpoints, but those require a signed-in session the connector's
      // OAuth token doesn't have, so this tool does the write itself after
      // checking the caller's admin role.
      const ctx = await auth.$context;
      const existingUser = await ctx.adapter.findOne<{ id: string }>({
        model: "user",
        where: [{ field: "email", value: email }],
      });
      if (existingUser) {
        const existingMember = await ctx.adapter.findOne<{ id: string }>({
          model: "member",
          where: [
            { field: "organizationId", value: caller.orgId },
            { field: "userId", value: existingUser.id },
          ],
        });
        if (existingMember) {
          return {
            content: [{ type: "text", text: `400: ${email} is already a member of your company.` }],
            isError: true,
          };
        }
      }
      const existingInvitation = await ctx.adapter.findOne<{ id: string }>({
        model: "invitation",
        where: [
          { field: "organizationId", value: caller.orgId },
          { field: "email", value: email },
          { field: "status", value: "pending" },
        ],
      });
      if (!existingInvitation) {
        // Step 20: the plan's member limit. Pending invitations count too,
        // so a company can't invite past the limit and have them all accept.
        const { plan } = await planAndUsage(caller);
        const seats = await caller.env.DB.prepare(
          `SELECT (SELECT COUNT(*) FROM member WHERE organizationId = ?1)
                + (SELECT COUNT(*) FROM invitation WHERE organizationId = ?1 AND status = 'pending') AS n`,
        )
          .bind(caller.orgId)
          .first<{ n: number }>();
        if ((seats?.n ?? 0) >= plan.limits.maxMembers) {
          return {
            content: [
              {
                type: "text",
                text: `Plan limit reached: the ${plan.name} plan allows ${plan.limits.maxMembers} members, counting pending invitations, and your company has ${seats?.n ?? 0}. Remove a member, or upgrade at ${billingPageUrl(caller.env)} (it opens outside the chat), or call upgrade_plan.`,
              },
            ],
            isError: true,
          };
        }
      }
      const invitation =
        existingInvitation ??
        (await ctx.adapter.create<Record<string, unknown>, { id: string }>({
          model: "invitation",
          data: {
            organizationId: caller.orgId,
            email,
            role,
            status: "pending",
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            inviterId: caller.userId,
          },
        }));
      const acceptUrl = `${caller.env.BETTER_AUTH_URL}/accept-invitation?invitation=${invitation.id}`;
      return {
        content: [
          {
            type: "text",
            text: `Invited ${email} as ${role}. Share this link — they accept it signed in with ${email}: ${acceptUrl}`,
          },
        ],
        structuredContent: { invitationId: invitation.id, acceptUrl },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove someone from your company by email. Admins only. They lose access on their next call. You can't remove yourself.",
      inputSchema: z.object({
        email: z.email().describe("The member's email address."),
        confirm: z.string().optional().describe("Type the member's email to confirm, once asked."),
        confirmationToken: z.string().optional().describe("Echo back the token this tool returned when it first asked for confirmation."),
      }),
      outputSchema: z.object({ removed: z.boolean(), ...pendingConfirmationShape }),
      annotations: {
        title: "Remove a member",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      scopeChallenge: needsAdmin,
    },
    async ({ email, confirm, confirmationToken }, mcpCtx) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      if (caller.role !== "admin") {
        return {
          content: [{ type: "text", text: "403: only a company admin can remove members." }],
          isError: true,
        };
      }
      const authContext = await auth.$context;
      const targetUser = await authContext.adapter.findOne<{ id: string }>({
        model: "user",
        where: [{ field: "email", value: email }],
      });
      if (targetUser && targetUser.id === caller.userId) {
        return {
          content: [{ type: "text", text: "400: you can't remove yourself. Ask another admin." }],
          isError: true,
        };
      }
      // Same "not found" message whether the email has no account at all or
      // simply isn't in this company — this tool must never become a way to
      // discover whether an email address has an account anywhere else on
      // the server.
      const member =
        targetUser &&
        (await authContext.adapter.findOne<{ id: string }>({
          model: "member",
          where: [
            { field: "organizationId", value: caller.orgId },
            { field: "userId", value: targetUser.id },
          ],
        }));
      if (!member) {
        return {
          content: [{ type: "text", text: `400: ${email} is not a member of your company.` }],
          isError: true,
        };
      }
      const confirmation = await requestConfirmation(
        "remove_member",
        { email, confirm, confirmationToken },
        mcpCtx,
        {
          message: `This removes ${email} from your company. They lose access on their next call. This cannot be undone.`,
          requiredWord: email,
          pendingOutput: { removed: false },
        },
      );
      if (confirmation.status === "ask") return confirmation.result;
      if (confirmation.status === "refused") {
        return { content: [{ type: "text", text: `400: ${confirmation.reason}` }], isError: true };
      }
      await authContext.adapter.delete({ model: "member", where: [{ field: "id", value: member.id }] });
      return {
        content: [
          { type: "text", text: `Removed ${email} from your company. They lose access on their next call.` },
        ],
        structuredContent: { removed: true },
      };
    },
  );

  const draftOutputSchema = z.object({
    draftId: z.string(),
    customerId: z.string().nullable(),
    lineItems: z.array(z.object({ productId: z.string(), quantity: z.number() })),
  });
  // Draft (src/user-state.ts) also carries an internal updatedAt the
  // schema above doesn't declare — picked out explicitly rather than
  // relying on the validator to drop it.
  function toDraftOutput(draft: Draft): z.infer<typeof draftOutputSchema> {
    return { draftId: draft.draftId, customerId: draft.customerId, lineItems: draft.lineItems };
  }

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to draft order",
      description:
        "Add a line item to your own in-progress draft order, building it up over several messages. Use this only when the user says they will add more items later or wants to build the order step by step; for a complete order given in one message, use create_order instead. Set customerId on any call to set (or change) who the order is for; call this again with more line items before calling submit_draft. The draft is kept per user, not per conversation, so view_draft/submit_draft see the same draft from a later message too.",
      inputSchema: z.object({
        customerId: z.uuid().optional().describe("The customer this order is for. Optional on later calls."),
        productId: z.uuid().describe("The product to add."),
        quantity: z.number().int().positive().max(100000).describe("How many units to add (up to 100,000)."),
      }),
      outputSchema: draftOutputSchema,
      annotations: {
        title: "Add to draft order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      scopeChallenge: needsWrite,
    },
    async ({ customerId, productId, quantity }) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      const stub = exports.UserState.getByName(tenantObjectName(caller));
      const item: DraftLineItem = { productId, quantity };
      const draft = await stub.addToDraft(customerId ?? null, item);
      return {
        content: [
          {
            type: "text",
            text: `Draft now has ${draft.lineItems.length} line item(s)${draft.customerId ? ` for customer ${draft.customerId}` : " (no customer set yet)"}.`,
          },
        ],
        structuredContent: toDraftOutput(draft),
      };
    },
  );

  registerAppTool(
    server,
    "view_draft",
    {
      title: "View draft order",
      description: "Show your own in-progress draft order, if one exists, as an order card listing its products and quantities. Use this when the user asks what is in their draft or basket; to place an order in one go use create_order.",
      _meta: { ui: { resourceUri: ORDER_FORM_RESOURCE_URI } },
      inputSchema: z.object({}),
      outputSchema: z.object({ draft: draftOutputSchema.nullable() }),
      annotations: {
        title: "View draft order",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const caller = getCaller();
      const stub = exports.UserState.getByName(tenantObjectName(caller));
      const draft = await stub.viewDraft();
      return {
        content: [
          {
            type: "text",
            text: draft ? `Draft has ${draft.lineItems.length} line item(s).` : "No draft order in progress.",
          },
        ],
        structuredContent: { draft: draft ? toDraftOutput(draft) : null },
      };
    },
  ).update({ scopeChallenge: needsRead });

  server.registerTool(
    "clear_draft",
    {
      title: "Clear draft order",
      description: "Discard your own in-progress draft order without submitting it.",
      inputSchema: z.object({
        confirm: z.string().optional().describe("Type CLEAR to confirm, once asked."),
        confirmationToken: z.string().optional().describe("Echo back the token this tool returned when it first asked for confirmation."),
      }),
      outputSchema: z.object({ cleared: z.boolean(), ...pendingConfirmationShape }),
      annotations: {
        title: "Clear draft order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: needsWrite,
    },
    async ({ confirm, confirmationToken }, ctx) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      const confirmation = await requestConfirmation(
        "clear_draft",
        { confirm, confirmationToken },
        ctx,
        {
          message: "This discards your in-progress draft order. This cannot be undone.",
          requiredWord: "CLEAR",
          pendingOutput: { cleared: false },
        },
      );
      if (confirmation.status === "ask") return confirmation.result;
      if (confirmation.status === "refused") {
        return { content: [{ type: "text", text: `400: ${confirmation.reason}` }], isError: true };
      }
      const stub = exports.UserState.getByName(tenantObjectName(caller));
      await stub.clearDraft();
      return {
        content: [{ type: "text", text: "Draft order cleared." }],
        structuredContent: { cleared: true },
      };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit draft order",
      description:
        "Submit your own in-progress draft order as a real order for your company. Call this directly when the user says the draft is ready to place: if the draft is empty or has no customer, it returns a clear error, so there is no need to call view_draft first. Requires a customer and at least one line item (set with add_to_draft). Safe to call again after a failed or uncertain attempt: it never creates a second order for the same draft.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orderId: z.string(),
        orderDate: z.string(),
        total: z.string(),
      }),
      annotations: {
        title: "Submit draft order",
        readOnlyHint: false,
        destructiveHint: false,
        // Not idempotentHint: true — the *effect* (an order exists for
        // this draft) is idempotent, but a second call after the draft is
        // already cleared has nothing left to submit and errors instead
        // of silently no-opping, which is the honest behavior to declare.
        idempotentHint: false,
        openWorldHint: false,
      },
      scopeChallenge: needsWrite,
    },
    async () => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      const stub = exports.UserState.getByName(tenantObjectName(caller));
      const draft = await stub.viewDraft();
      if (!draft || draft.lineItems.length === 0) {
        return {
          content: [{ type: "text", text: "400: no draft order to submit. Call add_to_draft first." }],
          isError: true,
        };
      }
      if (!draft.customerId) {
        return {
          content: [{ type: "text", text: "400: the draft has no customer set. Call add_to_draft with a customerId." }],
          isError: true,
        };
      }
      try {
        // The order is written to Neon, through create_order's own
        // validation, before the draft is cleared — not the other way
        // round — so a failure here (bad customer/product, a dropped
        // connection) always leaves the draft intact to retry, and a
        // retry that *does* reach a saved order (createOrder's draftId
        // check, src/orders.ts) returns that same order instead of a
        // second one (this step's practice question 6).
        const { order, eventIds } = await forTenant(caller, async (client) => {
          const order = await createOrder(client, caller.orgId, draft.customerId as string, draft.lineItems, draft.draftId);
          const eventIds = await recordOrderEvents(client, caller, order);
          return { order, eventIds };
        });
        await publishOrderEvents(caller, eventIds);
        await stub.clearDraft();
        return {
          content: [
            {
              type: "text",
              text: `Order ${order.orderId} placed for ${order.total} on ${order.orderDate}. Draft cleared.`,
            },
          ],
          structuredContent: { orderId: order.orderId, orderDate: order.orderDate, total: order.total },
        };
      } catch (err) {
        if (err instanceof OrderValidationError) {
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
    "bulk_import_orders",
    {
      title: "Bulk import orders from CSV",
      description:
        `Import historical orders from CSV text for your own company, in the background. The CSV's first line must be exactly:\n${CSV_HEADER}\nEach later line is one order: an existing or new customer (matched by email — new ones are created, existing ones are never overwritten), an existing product in your catalog (matched by name, case-sensitive), a positive whole quantity, and optionally a historical unit_price (otherwise the catalog's current price is used) and order_date in YYYY-MM-DD (otherwise today). Returns an import id right away — call get_import_status with it to see progress and which rows failed, and why. Admins only, and kept under ${MAX_CSV_CHARS} characters and ${MAX_IMPORT_ROWS} rows per call for now (a future step adds direct file uploads for larger files).`,
      inputSchema: z.object({
        csv: z.string().min(1).max(MAX_CSV_CHARS).describe(`CSV text: header "${CSV_HEADER}" then one row per order.`),
        confirm: z.string().optional().describe("Type CONFIRM to confirm, once asked."),
        confirmationToken: z.string().optional().describe("Echo back the token this tool returned when it first asked for confirmation."),
      }),
      outputSchema: z.object({
        importId: z.string(),
        totalRows: z.number(),
        ...pendingConfirmationShape,
      }),
      annotations: {
        title: "Bulk import orders from CSV",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      scopeChallenge: needsAdmin,
    },
    async ({ csv, confirm, confirmationToken }, ctx) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      if (caller.role !== "admin") {
        return {
          content: [{ type: "text", text: "403: only a company admin can bulk import orders." }],
          isError: true,
        };
      }
      let rows;
      try {
        rows = parseImportCsv(csv);
      } catch (err) {
        if (err instanceof CsvValidationError) {
          return { content: [{ type: "text", text: `400: ${err.message}` }], isError: true };
        }
        throw err;
      }
      const notCharged = await confirmAndCharge(
        caller,
        ctx,
        "bulk_import_orders",
        { csv, confirm, confirmationToken },
        "importRows",
        rows.length,
        { importId: "", totalRows: rows.length },
      );
      if (notCharged) return notCharged;
      const importId = crypto.randomUUID();
      await forTenant(caller, (client) =>
        client.query(
          "INSERT INTO imports (org_id, import_id, started_by_user_id, total_rows) VALUES ($1, $2, $3, $4)",
          [caller.orgId, importId, caller.userId, rows.length],
        ),
      );
      // The envelope — never a bare orgId/userId — travels on every
      // message so the consumer re-checks the caller's own current
      // membership and role before writing anything (AGENTS.md's
      // "Background work" and "Authority at run time" rules), rather than
      // trusting that this request's admin check still holds by the time
      // the message is actually processed.
      const envelope = toTenantEnvelope(caller, crypto.randomUUID());
      const batches = batchRows(rows, IMPORT_BATCH_SIZE);
      await caller.env.ORDER_IMPORTS.sendBatch(
        batches.map((batchOfRows) => ({
          body: { envelope, importId, rows: batchOfRows } satisfies ImportBatchMessage,
        })),
      );
      return {
        content: [
          {
            type: "text",
            text: `Import ${importId} queued: ${rows.length} row(s) in ${batches.length} batch(es). Call get_import_status with this id to check progress.`,
          },
        ],
        structuredContent: { importId, totalRows: rows.length },
      };
    },
  );

  registerAppTool(
    server,
    "get_import_status",
    {
      title: "Get bulk import status",
      description:
        "Check progress on a bulk order import you started with bulk_import_orders: how many rows are done, how many failed and why, and whether it's finished, shown as a live progress card that updates until the import finishes. Only shows imports you started yourself.",
      _meta: { ui: { resourceUri: TASK_STATUS_RESOURCE_URI } },
      inputSchema: z.object({
        importId: z.uuid().describe("The importId returned by bulk_import_orders."),
      }),
      outputSchema: z.object({
        importId: z.string(),
        status: z.enum(["processing", "done", "refused"]),
        refusedReason: z.string().nullable(),
        totalRows: z.number(),
        rowsDone: z.number(),
        rowsFailed: z.number(),
        finished: z.boolean(),
        failures: z.array(z.object({ rowNumber: z.number(), reason: z.string() })),
      }),
      annotations: {
        title: "Get bulk import status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ importId }) => {
      const caller = getCaller();
      const status = await forTenant(caller, (client) =>
        getImportStatus(client, caller.orgId, caller.userId, importId),
      );
      if (!status) {
        return {
          content: [{ type: "text", text: `404: no import ${importId} found that you started.` }],
          isError: true,
        };
      }
      const finished = status.status !== "processing";
      // A failure reason can quote the row's own text (e.g. `invalid
      // quantity: "<whatever the row said>"`), which nobody here wrote —
      // marked untrusted for the same reason list_orders marks customer
      // and product names.
      const failuresText = status.failures.length
        ? `\n${UNTRUSTED_RECORDS_NOTE}\nFailed rows${status.rowsFailed > status.failures.length ? ` (showing ${status.failures.length} of ${status.rowsFailed})` : ""}:\n` +
          status.failures.map((f) => `  row ${f.rowNumber}: ${markUntrusted("import-row-reason", f.reason)}`).join("\n")
        : "";
      return {
        content: [
          {
            type: "text",
            text:
              `Import ${status.importId}: ${status.status}${status.refusedReason ? ` (${status.refusedReason})` : ""}. ` +
              `${status.rowsDone + status.rowsFailed}/${status.totalRows} row(s) processed — ${status.rowsDone} done, ${status.rowsFailed} failed.` +
              failuresText,
          },
        ],
        structuredContent: { ...status, finished },
      };
    },
  ).update({ scopeChallenge: needsRead });

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Start generating a sales report for one calendar year, in the background: totals by month, by product, and by customer. Use this for an ordinary single-year report request. If the user wants a range of years, or wants to watch the run as a task and cancel it, use generate_sales_report instead. Returns a report id right away — call get_report_status with it to watch progress. Once the totals are ready, a company admin must call approve_report before the report is published.",
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).describe("The calendar year to report on, e.g. 2026."),
        confirm: z.string().optional().describe("Type CONFIRM to confirm, once asked."),
        confirmationToken: z.string().optional().describe("Echo back the token this tool returned when it first asked for confirmation."),
      }),
      outputSchema: z.object({
        reportId: z.string(),
        ...pendingConfirmationShape,
      }),
      annotations: {
        title: "Start a yearly sales report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      scopeChallenge: needsWrite,
    },
    async ({ year, confirm, confirmationToken }, ctx) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      const notCharged = await confirmAndCharge(
        caller,
        ctx,
        "start_sales_report",
        { year, confirm, confirmationToken },
        "reports",
        1,
        { reportId: "" },
      );
      if (notCharged) return notCharged;
      const reportId = crypto.randomUUID();
      await forTenant(caller, (client) =>
        client.query(
          "INSERT INTO sales_reports (org_id, report_id, started_by_user_id, year) VALUES ($1, $2, $3, $4)",
          [caller.orgId, reportId, caller.userId, year],
        ),
      );
      // The envelope — never a bare orgId/userId — travels with the run so
      // the publish step re-checks the caller's own current membership
      // right before publishing (AGENTS.md's "Background work" and
      // "Authority at run time" rules), rather than trusting that this
      // request's membership still holds by then.
      const envelope = toTenantEnvelope(caller, crypto.randomUUID());
      await caller.env.SALES_REPORT_WORKFLOW.create({
        id: reportId,
        params: { envelope, year } satisfies SalesReportParams,
      });
      return {
        content: [
          {
            type: "text",
            text: `Report ${reportId} started for ${year}. Call get_report_status with this id to check progress.`,
          },
        ],
        structuredContent: { reportId },
      };
    },
  );

  registerAppTool(
    server,
    "get_report_status",
    {
      title: "Get sales report status",
      description:
        "Check progress on a sales report started with start_sales_report or generate_sales_report: whether it's still running, waiting on a multi-year confirmation, waiting for a company admin's approval, published, cancelled, or refused and why, shown as a report card with the totals by month, product and customer once it is finished. Visible to anyone in your company, not only whoever started it, since the admin who approves a report may be someone else.",
      _meta: { ui: { resourceUri: SALES_REPORT_RESOURCE_URI } },
      inputSchema: z.object({
        reportId: z.uuid().describe("The reportId returned by start_sales_report."),
      }),
      outputSchema: z.object({
        reportId: z.string(),
        year: z.number(),
        status: z.enum([
          "running",
          "waiting_confirmation",
          "waiting_approval",
          "published",
          "refused",
          "cancelled",
          "failed",
        ]),
        refusedReason: z.string().nullable(),
        summary: z
          .object({
            byMonth: z.array(z.object({ label: z.string(), revenue: z.number() })),
            byProduct: z.array(z.object({ label: z.string(), revenue: z.number() })),
            byCustomer: z.array(z.object({ label: z.string(), revenue: z.number() })),
          })
          .nullable(),
      }),
      annotations: {
        title: "Get sales report status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ reportId }) => {
      const caller = getCaller();
      const { rows } = await forTenant(caller, (client) =>
        client.query<{
          year: number;
          status: "running" | "waiting_confirmation" | "waiting_approval" | "published" | "refused" | "cancelled" | "failed";
          refused_reason: string | null;
          summary: unknown | null;
        }>(
          "SELECT year, status, refused_reason, summary FROM sales_reports WHERE org_id = $1 AND report_id = $2",
          [caller.orgId, reportId],
        ),
      );
      const report = rows[0];
      if (!report) {
        return {
          content: [{ type: "text", text: `404: no report ${reportId} found for your company.` }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `Report ${reportId} (${report.year}): ${report.status}${report.refused_reason ? ` (${report.refused_reason})` : ""}.`,
          },
        ],
        structuredContent: {
          reportId,
          year: report.year,
          status: report.status,
          refusedReason: report.refused_reason,
          summary: (report.summary as never) ?? null,
        },
      };
    },
  ).update({ scopeChallenge: needsRead });

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a sales report that is waiting for approval, so it can be published. Admins only. Call this directly when the user says they have reviewed a report and want it approved or published: it checks that the report exists, belongs to your company and is waiting for approval, and returns a clear error otherwise, so there is no need to call get_report_status first. The actual publish step re-checks you're still an admin and the report's starter is still a member at that moment, so a demotion after this call can still stop the report from publishing.",
      inputSchema: z.object({
        reportId: z.uuid().describe("The reportId returned by start_sales_report."),
      }),
      outputSchema: z.object({
        reportId: z.string(),
      }),
      annotations: {
        title: "Approve a sales report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      scopeChallenge: needsAdmin,
    },
    async ({ reportId }) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      if (caller.role !== "admin") {
        return {
          content: [{ type: "text", text: "403: only a company admin can approve a sales report." }],
          isError: true,
        };
      }
      const { rows } = await forTenant(caller, (client) =>
        client.query<{ status: string }>("SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2", [
          caller.orgId,
          reportId,
        ]),
      );
      const report = rows[0];
      if (!report) {
        return {
          content: [{ type: "text", text: `404: no report ${reportId} found for your company.` }],
          isError: true,
        };
      }
      if (report.status !== "waiting_approval") {
        return {
          content: [
            { type: "text", text: `409: report ${reportId} is "${report.status}", not waiting for approval.` },
          ],
          isError: true,
        };
      }
      const instance = await caller.env.SALES_REPORT_WORKFLOW.get(reportId);
      await instance.sendEvent({ type: "report-approval", payload: { approverUserId: caller.userId } });
      return {
        content: [{ type: "text", text: `Report ${reportId} approved. It will publish shortly.` }],
        structuredContent: { reportId },
      };
    },
  );

  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        "Use this when the user wants a sales report covering a range of years, or wants to watch the run as a task and be able to cancel it; for an ordinary single-year report, use start_sales_report. Start generating a sales report for one calendar year, or — for clients that support the MCP Tasks extension — a range of years, as a task you can track with tasks/get, cancel with tasks/cancel, and whose result tasks/get returns once published. A range covering more than one year needs your confirmation first (the task moves to input_required); answer it with tasks/update. Clients without Tasks support get the same report id back as start_sales_report, to poll with get_report_status — start_sales_report and get_report_status keep working unchanged either way. Once the totals are ready, a company admin must call approve_report before the report is published.",
      _meta: { ui: { resourceUri: TASK_STATUS_RESOURCE_URI } },
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).describe("The first (or only) calendar year to report on."),
        endYear: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .optional()
          .describe("The last calendar year, when reporting on more than one year. Omit for a single-year report."),
        confirm: z.string().optional().describe("Type CONFIRM to confirm, once asked."),
        confirmationToken: z.string().optional().describe("Echo back the token this tool returned when it first asked for confirmation."),
      }),
      outputSchema: z.object({
        ...pendingConfirmationShape,
        reportId: z.string(),
        year: z.number(),
        endYear: z.number().nullable(),
        status: z.enum(["running", "waiting_confirmation", "waiting_approval", "published", "refused", "cancelled", "failed"]),
        refusedReason: z.string().nullable(),
        summary: z
          .object({
            byMonth: z.array(z.object({ label: z.string(), revenue: z.number() })),
            byProduct: z.array(z.object({ label: z.string(), revenue: z.number() })),
            byCustomer: z.array(z.object({ label: z.string(), revenue: z.number() })),
          })
          .nullable(),
      }),
      annotations: {
        title: "Generate a sales report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year, endYear, confirm, confirmationToken }, ctx) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      if (endYear !== undefined && endYear < year) {
        return {
          content: [{ type: "text", text: "400: endYear must be on or after year." }],
          isError: true,
        };
      }
      const notCharged = await confirmAndCharge(
        caller,
        ctx,
        "generate_sales_report",
        { year, endYear, confirm, confirmationToken },
        "reports",
        1,
        { reportId: "", year, endYear: endYear ?? null, status: "waiting_confirmation", refusedReason: null, summary: null },
      );
      if (notCharged) return notCharged;
      const multiYear = endYear !== undefined && endYear > year;
      const reportId = crypto.randomUUID();
      await forTenant(caller, (client) =>
        client.query(
          "INSERT INTO sales_reports (org_id, report_id, started_by_user_id, year, end_year, status, progress_message) VALUES ($1, $2, $3, $4, $5, $6, $7)",
          [
            caller.orgId,
            reportId,
            caller.userId,
            year,
            endYear ?? null,
            multiYear ? "waiting_confirmation" : "running",
            multiYear ? `confirm a ${endYear! - year + 1}-year report before it runs` : "reading orders",
          ],
        ),
      );
      const envelope = toTenantEnvelope(caller, crypto.randomUUID());
      await caller.env.SALES_REPORT_WORKFLOW.create({
        id: reportId,
        params: { envelope, year, endYear } satisfies SalesReportParams,
      });
      const usesTasks = hasTaskCapability(ctx.mcpReq);
      const structuredContent = {
        reportId,
        year,
        endYear: endYear ?? null,
        status: multiYear ? ("waiting_confirmation" as const) : ("running" as const),
        refusedReason: null,
        summary: null,
      };
      return {
        content: [
          {
            type: "text",
            text: usesTasks
              ? `Task ${reportId} started. Check it with tasks/get — a multi-year report will need your confirmation via tasks/update first.`
              : `Report ${reportId} started for ${year}${endYear ? `-${endYear}` : ""}. Call get_report_status with this id to check progress.`,
          },
        ],
        structuredContent,
      };
    },
  ).update({ scopeChallenge: needsWrite });

  // Step 20: the plan. Both tools are free (src/billing/meters.ts), so a
  // company that has hit a limit can still see why and fix it.
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Get my company's plan and usage",
      description:
        "Show your company's Stockroom plan (Free, Pro or Team), its status, and this month's usage against each limit (tool calls, AI searches, sales reports, imported rows, members), with the date usage resets, shown as a plan card. Call it when the user asks what plan they're on or how much they've used, or after a plan-limit error or an upgrade. Never counts against the plan.",
      _meta: { ui: { resourceUri: PLAN_USAGE_RESOURCE_URI } },
      inputSchema: z.object({}),
      outputSchema: z.object({
        plan: z.object({
          planId: z.enum(["free", "pro", "team"]),
          name: z.string(),
          status: z.enum(["active", "past_due", "canceled"]),
          priceCents: z.number(),
        }),
        meters: z.array(z.object({ meter: z.string(), label: z.string(), used: z.number(), limit: z.number() })),
        month: z.string(),
        resetsOn: z.string(),
        billingUrl: z.string(),
      }),
      annotations: {
        title: "Get my company's plan and usage",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const caller = getCaller();
      const { plan, usage, month } = await planAndUsage(caller);
      const members = await caller.env.DB.prepare("SELECT COUNT(*) AS n FROM member WHERE organizationId = ?")
        .bind(caller.orgId)
        .first<{ n: number }>();
      const meters = [
        { meter: "calls", label: "Tool calls", used: usage.calls, limit: plan.limits.monthlyCalls },
        { meter: "aiCalls", label: "AI searches", used: usage.aiCalls, limit: plan.limits.monthlyAiCalls },
        { meter: "reports", label: "Sales reports", used: usage.reports, limit: plan.limits.monthlyReports },
        { meter: "importRows", label: "Imported rows", used: usage.importRows, limit: plan.limits.monthlyImportRows },
        { meter: "members", label: "Members", used: members?.n ?? 0, limit: plan.limits.maxMembers },
      ];
      const structuredContent = {
        plan: { planId: plan.planId, name: plan.name, status: plan.status, priceCents: plan.priceCents },
        meters,
        month,
        resetsOn: resetsOn(month),
        billingUrl: billingPageUrl(caller.env),
      };
      const summary = meters.map((m) => `${m.label}: ${m.used} of ${m.limit}`).join("; ");
      return {
        content: [
          {
            type: "text",
            text: `${plan.name} plan (${plan.status}). This month: ${summary}. Usage resets on ${structuredContent.resetsOn}. Billing page: ${structuredContent.billingUrl}`,
          },
        ],
        structuredContent,
      };
    },
  ).update({ scopeChallenge: needsRead });

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Start an upgrade of your company's plan to Pro ($29 a month) or Team ($99 a month). Admins only. Returns a Stripe page for the user to open in their browser: payment happens there, never in the chat, so never ask the user for card details. The plan changes only after Stripe confirms the payment; afterwards call get_my_plan to show it. A company that already pays gets Stripe's billing portal instead, where its plan can be changed or canceled.",
      inputSchema: z.object({
        plan: z.enum(["pro", "team"]).describe("The plan to move to."),
      }),
      outputSchema: z.object({
        url: z.string(),
        opensIn: z.literal("browser"),
        planChanged: z.literal(false),
      }),
      annotations: {
        title: "Upgrade the company's plan",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      scopeChallenge: needsAdmin,
    },
    async ({ plan }) => {
      const caller = getCaller();
      const limitError = await rateLimitError(caller);
      if (limitError) return limitError;
      // Re-checked live in D1 by startCheckout too; this gives the clearer
      // message first.
      if (!(await isCompanyAdmin(caller.env, caller.userId, caller.orgId))) {
        return {
          content: [
            {
              type: "text",
              text: `403: only a company admin can change the plan. Ask an admin to upgrade at ${billingPageUrl(caller.env)}.`,
            },
          ],
          isError: true,
        };
      }
      const current = (await planAndUsage(caller)).plan;
      // A second Checkout would start a second subscription, so a company
      // that already pays changes its plan in Stripe's portal instead.
      const paying = current.planId !== "free" && current.status !== "canceled";
      const started = paying
        ? await startPortal(caller.env, { orgId: caller.orgId, userId: caller.userId })
        : await startCheckout(caller.env, { orgId: caller.orgId, userId: caller.userId, planId: plan });
      if (!started.ok) {
        return { content: [{ type: "text", text: `400: ${started.reason}` }], isError: true };
      }
      const text = paying
        ? `Your company already pays for ${current.name}. Open Stripe's billing portal in your browser to switch to ${plan === "pro" ? "Pro" : "Team"}: ${started.url}`
        : `Open this Stripe Checkout page in your browser to pay for ${plan === "pro" ? "Pro ($29 a month)" : "Team ($99 a month)"}: ${started.url}`;
      return {
        content: [
          {
            type: "text",
            text: `${text}\nThe plan has not changed yet: it changes only when Stripe confirms the payment. Then call get_my_plan.`,
          },
        ],
        structuredContent: { url: started.url, opensIn: "browser" as const, planChanged: false as const },
      };
    },
  );

  server.registerTool(
    "subscribe_to_events",
    {
      title: "Subscribe to order and sales events",
      description:
        "Subscribe your own account to order.created and/or sales.threshold_reached events for your company, delivered to a webhook URL you provide (https only, a public host — not localhost or a private address). Replaces any subscription you already have, rather than adding a second one. Omit webhookUrl to just mark yourself interested without a webhook: use list_recent_events to poll instead, since Events extension push support varies by client (see this step's NOTES.md).",
      inputSchema: z.object({
        eventTypes: z.array(z.enum(eventTypeNames)).min(1).describe("Which event types to receive."),
        webhookUrl: z
          .string()
          .url()
          .optional()
          .describe("Where to POST each event. Must be https and a public host. Omit to subscribe without a webhook."),
      }),
      outputSchema: z.object({
        subscriptionId: z.string(),
        eventTypes: z.array(z.enum(eventTypeNames)),
        webhookUrl: z.string().nullable(),
      }),
      annotations: {
        title: "Subscribe to order and sales events",
        readOnlyHint: false,
        // It replaces any existing subscription (an overwrite), and it sends
        // events to a webhook URL the user chooses, an arbitrary destination
        // (OpenAI plugin guidelines 6.3).
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      scopeChallenge: needsWrite,
    },
    async ({ eventTypes, webhookUrl }) => {
      const caller = getCaller();
      if (webhookUrl && !isSafeWebhookUrl(webhookUrl)) {
        return {
          content: [
            {
              type: "text",
              text: "400: webhookUrl must be https, and not localhost or a private/internal address.",
            },
          ],
          isError: true,
        };
      }
      const stub = exports.CompanyEvents.getByName(tenantCompanyObjectName(caller));
      const subscription = await stub.subscribe(caller.userId, eventTypes as EventType[], webhookUrl ?? null);
      return {
        content: [
          {
            type: "text",
            text: `Subscribed to ${eventTypes.join(", ")}${webhookUrl ? ` at ${webhookUrl}` : " (no webhook — poll with list_recent_events)"}.`,
          },
        ],
        structuredContent: {
          subscriptionId: subscription.subscriptionId,
          eventTypes: subscription.eventTypes,
          webhookUrl: subscription.webhookUrl,
        },
      };
    },
  );

  server.registerTool(
    "unsubscribe_from_events",
    {
      title: "Unsubscribe from order and sales events",
      description: "Removes your own event subscription for your company, if you have one.",
      inputSchema: z.object({}),
      outputSchema: z.object({ removed: z.boolean() }),
      annotations: {
        title: "Unsubscribe from order and sales events",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: needsWrite,
    },
    async () => {
      const caller = getCaller();
      const stub = exports.CompanyEvents.getByName(tenantCompanyObjectName(caller));
      const removed = await stub.unsubscribe(caller.userId);
      return {
        content: [{ type: "text", text: removed ? "Subscription removed." : "You had no subscription." }],
        structuredContent: { removed },
      };
    },
  );

  server.registerTool(
    "list_recent_events",
    {
      title: "List recent order and sales events",
      description:
        "List your company's most recent order.created and sales.threshold_reached events, newest first. The fallback for clients that don't support the MCP Events extension's push or webhook delivery yet (see this step's NOTES.md) — poll this instead of waiting to be notified.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).optional().describe("How many events to return, newest first. Default 20."),
      }),
      outputSchema: z.object({
        events: z.array(
          z.object({
            eventId: z.string(),
            type: z.enum(eventTypeNames),
            payload: z.record(z.string(), z.unknown()),
            createdAt: z.string(),
          }),
        ),
      }),
      annotations: {
        title: "List recent order and sales events",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: needsRead,
    },
    async ({ limit }) => {
      const caller = getCaller();
      const events = await forTenant(caller, (client) => listRecentEvents(client, caller.orgId, limit ?? 20));
      return {
        content: [
          {
            type: "text",
            // Every payload field here (customerName especially) was
            // written by whoever placed the order, not by this tool —
            // the JSON structure itself is a boundary, but the preface
            // still says so explicitly, same as every other tool result
            // that quotes record text (list_orders, get_import_status).
            text: events.length === 0 ? "No events yet." : `${UNTRUSTED_RECORDS_NOTE}\n\n${JSON.stringify(events, null, 2)}`,
          },
        ],
        structuredContent: { events },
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

// Annotated, not inferred: cloudflare.config.ts infers Env from this module's
// exports, so an inferred handler type that mentions Env would be circular.
const worker: ExportedHandler<Env> = {
  // Every path except /mcp is handed to Better Auth's own handler: it
  // serves both its /api/auth/* routes (sign-in, sign-up, the
  // organization endpoints, JWKS, ...) and the RFC 8414/9728
  // /.well-known/* discovery documents, which its oauth-provider plugin
  // answers directly from the request's pathname regardless of basePath.
  //
  // /mcp itself is wrapped with requireMcpAuth, which verifies the bearer
  // token locally against the JWKS (signature, issuer, audience, expiry)
  // and hands back the verified claims. From those we re-check the
  // caller's current membership, role and tenant tier on every single
  // request (never trusting a cached or token-embedded value) and make
  // the result available to every tool, resource and prompt handler via
  // the tenant module's runWithTenant/getCaller (src/tenant.ts).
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
    if (url.pathname === "/accept-invitation") {
      return acceptInvitationPage(url);
    }
    // Step 20: billing, outside the chat (src/billing/). These must come
    // before the Better Auth catch-all below, which would otherwise answer
    // them with a 404.
    if (url.pathname === "/stripe/webhook") {
      return handleStripeWebhook(request, env);
    }
    if (url.pathname === "/billing") {
      return billingPage(request, env, url);
    }
    if (url.pathname === "/billing/checkout") {
      return billingCheckout(request, env);
    }
    if (url.pathname === "/billing/portal") {
      return billingPortal(request, env);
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
        // Resolved fresh on every request, same as role above — a
        // company's tier can change (e.g. an upgrade to the enterprise
        // tier) without it ever carrying a stale value from a cached
        // token.
        const { tier, databaseBindingName } = await resolveTenantTier(env, orgId);
        const caller: TenantContext = {
          env,
          userId,
          orgId,
          role: membership.role,
          tier,
          databaseBindingName,
        };
        // Per-tool scope enforcement (the needsRead/needsWrite/needsAdmin
        // scopeChallenge wiring above) only runs if the SDK's handler is
        // given authInfo for THIS request. createMcpHandler's callable
        // form — handler(req, env, ctx) — never populates it (it reads
        // Workers' own OAuth-wrapper ctx.props convention, which this
        // server doesn't use); only its .fetch(req, { authInfo }) form
        // takes a caller-supplied AuthInfo. So this server uses .fetch
        // here, passing the scope list straight from the already-verified
        // JWT's own "scope" claim — requireMcpAuth has already checked
        // this token's issuer, audience and expiry before this callback
        // ever runs (see the comment above this `fetch` handler).
        const rawToken = request.headers.get("Authorization")?.slice("Bearer ".length) ?? "";
        const grantedScopes = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
        const authInfo = {
          token: rawToken,
          clientId: typeof claims.client_id === "string" ? claims.client_id : "unknown",
          scopes: grantedScopes,
          expiresAt: claims.exp,
          resource: new URL(mcpResource),
        };
        // Step 16, prompt 6: an audit log of tool calls. Read before
        // handler.fetch(req, ...) ever consumes req's own body — clone()
        // gives this an independent copy of the stream, so reading it here
        // never starves the real dispatch below.
        const requestBody = await req.clone().text();
        const toolName = extractToolCallName(requestBody);
        const requestId = crypto.randomUUID();
        const startedAt = Date.now();
        // Step 20: the plan check, here rather than in each tool, so every
        // tool call (a widget's callServerTool included, and any tool added
        // later) is charged against the company's monthly plan before it
        // runs. A refused call never reaches the MCP handler; its refusal
        // is still audited below like any other failed call.
        const refusal = await gateToolCall(caller, requestBody);
        const response = refusal ?? (await runWithTenant(caller, () => handler.fetch(req, { authInfo })));
        if (toolName) {
          // Cloned before anything reads the original response's body, so
          // the copy returned to the caller below is untouched; both the
          // audit write and the structured log run after this handler has
          // already returned (ctx.waitUntil), so neither adds latency to
          // the real response.
          const auditResponse = response.clone();
          const durationMs = Date.now() - startedAt;
          ctx.waitUntil(
            auditResponse.text().then((body) => {
              const result = classifyToolCallResult(body);
              logToolCall({
                event: "tool_call",
                tool: toolName,
                userId: caller.userId,
                orgId: caller.orgId,
                requestId,
                durationMs,
                result,
              });
              return recordToolCallAudit(caller, toolName, result);
            }),
          );
        }
        return response;
      },
      { resource: mcpResource },
    )(request);
  },

  // Dispatches by queue name: "...-order-imports" (and its dead-letter
  // queue) goes to processImportQueueBatch, and "...-events" (and its own
  // dead-letter queue) goes to processEventsQueueBatch. Matched on the
  // suffix, not a full name, because each environment's queue names differ
  // (learn-mcp-step-20-events in production, learn-mcp-step-20-staging-events
  // in staging and dev); this one Worker consumes all four in each.
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    if (/-events(-dlq)?$/.test(batch.queue)) {
      await processEventsQueueBatch(batch as MessageBatch<EventDeliveryMessage>, env);
    } else {
      await processImportQueueBatch(batch as MessageBatch<ImportBatchMessage>, env);
    }
  },
};
export default worker;

// Consumes both learn-mcp-step-20-order-imports and its dead-letter
// queue. batch.queue tells the two apart. Delivery is at least once, so
// every write below is keyed by (import id, row number) and safe to
// repeat (src/import.ts).
async function processImportQueueBatch(batch: MessageBatch<ImportBatchMessage>, env: Env): Promise<void> {
  const isDeadLetter = batch.queue.endsWith("-dlq");
  for (const message of batch.messages as Message<ImportBatchMessage>[]) {
    const { envelope, importId, rows } = message.body;
    const rowNumbers = rows.map((r) => r.rowNumber);
    try {
      const { tier, databaseBindingName } = await resolveTenantTier(env, envelope.orgId);

      if (isDeadLetter) {
        // The batch already failed every retry — there is nothing left
        // to re-check or write except that it's over (this step's
        // practice question 3).
        const tenantCtx: TenantContext = {
          env,
          orgId: envelope.orgId,
          userId: envelope.userId,
          role: "",
          tier,
          databaseBindingName,
        };
        await forTenant(tenantCtx, (client) =>
          markBatchDeadLettered(client, envelope.orgId, importId, rowNumbers),
        );
        message.ack();
        continue;
      }

      // Authority at run time (AGENTS.md): this batch may run long
      // after bulk_import_orders checked the caller was an admin, so
      // that check is re-done here, against the database, not trusted
      // from the envelope — a removal or a demotion to "member" since
      // the import started refuses the rest of it instead of writing.
      const membership = await env.DB.prepare(
        "SELECT role FROM member WHERE userId = ? AND organizationId = ?",
      )
        .bind(envelope.userId, envelope.orgId)
        .first<{ role: string }>();
      const tenantCtx: TenantContext = {
        env,
        orgId: envelope.orgId,
        userId: envelope.userId,
        role: membership?.role ?? "",
        tier,
        databaseBindingName,
      };
      if (!membership) {
        await forTenant(tenantCtx, (client) =>
          refuseImportRows(
            client,
            envelope.orgId,
            importId,
            rowNumbers,
            "refused: the user who started this import is no longer a member of the company",
          ),
        );
        message.ack();
        continue;
      }
      if (membership.role !== "admin") {
        await forTenant(tenantCtx, (client) =>
          refuseImportRows(
            client,
            envelope.orgId,
            importId,
            rowNumbers,
            "refused: the user who started this import is no longer a company admin",
          ),
        );
        message.ack();
        continue;
      }

      // Step 20: the plan re-check, beside the role re-check above. A
      // cancellation after the import started stops its remaining batches.
      const startedAt = await forTenant(tenantCtx, async (client) => {
        const { rows: found } = await client.query<{ created_at: Date }>(
          "SELECT created_at FROM imports WHERE org_id = $1 AND import_id = $2",
          [envelope.orgId, importId],
        );
        return found[0]?.created_at ?? new Date(0);
      });
      const planRefusal = await planRefusalForWork(tenantCtx, startedAt);
      if (planRefusal) {
        await forTenant(tenantCtx, (client) =>
          refuseImportRows(client, envelope.orgId, importId, rowNumbers, planRefusal),
        );
        message.ack();
        continue;
      }

      await withSpan("import.process_batch", envelope.requestId, () =>
        forTenant(tenantCtx, (client) => processImportRows(client, envelope.orgId, importId, rows)),
      );
      message.ack();
    } catch (err) {
      // An unexpected error (a dropped connection, a Hyperdrive hiccup)
      // is the one case this step's README asks to retry: per-row
      // problems (a bad quantity, an unknown product) are caught and
      // recorded inside processImportRows itself, and never reach here,
      // so this message is only retried for failures that might
      // actually succeed next time.
      console.error(`queue ${batch.queue}: import ${message.body.importId} batch failed, will retry:`, err);
      message.retry();
    }
  }
}

// Consumes both learn-mcp-step-20-events and its dead-letter queue.
// batch.queue tells the two apart. Each message is one {envelope,
// eventId} pointer to an already-committed outbox row (src/events.ts) —
// delivery itself (deliverEvent) re-reads the row and is safe to repeat,
// since every subscriber is expected to dedupe on the event's own id
// (this step's practice question 2).
async function processEventsQueueBatch(batch: MessageBatch<EventDeliveryMessage>, env: Env): Promise<void> {
  const isDeadLetter = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    const { envelope, eventId } = message.body;
    try {
      const { tier, databaseBindingName } = await resolveTenantTier(env, envelope.orgId);
      const tenantCtx: Pick<TenantContext, "env" | "orgId" | "tier" | "databaseBindingName"> = {
        env,
        orgId: envelope.orgId,
        tier,
        databaseBindingName,
      };
      if (isDeadLetter) {
        // Delivery already failed every retry. There is no row left to
        // "refuse" the way markBatchDeadLettered does for imports — the
        // event itself is still in the outbox, undelivered, and
        // list_recent_events still returns it; this just logs that push
        // delivery gave up, for anyone reading the Worker's own logs.
        console.error(`event ${eventId} (org ${envelope.orgId}) ran out of delivery retries`);
        message.ack();
        continue;
      }
      // Unlike bulk_import_orders' writes, delivering an event makes no
      // business-table write of its own and needs no admin re-check —
      // delivery just reads an already-committed row and POSTs it to
      // subscribers this company's own members registered, so there is
      // no new authority to re-verify here (unlike AGENTS.md's "Authority
      // at run time" cases, which all guard a *write*).
      await withSpan("events.deliver", envelope.requestId, () => deliverEvent(tenantCtx, envelope, eventId));
      message.ack();
    } catch (err) {
      // A webhook failure itself never throws (deliverToWebhook in
      // src/events.ts catches it) — this only catches something
      // unexpected, like a dropped database connection reading the event
      // row back, which is worth retrying.
      console.error(`queue ${batch.queue}: event ${eventId} delivery failed, will retry:`, err);
      message.retry();
    }
  }
}
