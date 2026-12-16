// Registers the three ui:// resources that back this server's MCP App
// widgets. The HTML itself (React + the inlined ext-apps browser bundle)
// is built by scripts/build-widgets.ts from widgets/*/index.tsx into
// src/widgets.generated.ts — see that script for why a generated .ts
// module is used instead of a direct asset import.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { ORDERS_TABLE_HTML, SALES_CHART_HTML, ORDER_FORM_HTML, TASK_STATUS_HTML } from "./widgets.generated";

export const ORDERS_TABLE_RESOURCE_URI = "ui://widgets/orders-table.html";
export const SALES_CHART_RESOURCE_URI = "ui://widgets/sales-chart.html";
export const ORDER_FORM_RESOURCE_URI = "ui://widgets/order-form.html";
export const TASK_STATUS_RESOURCE_URI = "ui://widgets/task-status.html";

export function registerWidgets(server: McpServer): void {
  registerAppResource(
    server,
    "Orders Table",
    ORDERS_TABLE_RESOURCE_URI,
    { description: "Interactive table of this company's orders." },
    async () => ({
      contents: [{ uri: ORDERS_TABLE_RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: ORDERS_TABLE_HTML }],
    }),
  );

  registerAppResource(
    server,
    "Sales Chart",
    SALES_CHART_RESOURCE_URI,
    { description: "Chart of this company's revenue, grouped by month, product or customer." },
    async () => ({
      contents: [{ uri: SALES_CHART_RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: SALES_CHART_HTML }],
    }),
  );

  registerAppResource(
    server,
    "Order Form",
    ORDER_FORM_RESOURCE_URI,
    { description: "Form to place a new order for this company." },
    async () => ({
      contents: [{ uri: ORDER_FORM_RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: ORDER_FORM_HTML }],
    }),
  );

  registerAppResource(
    server,
    "Task Status",
    TASK_STATUS_RESOURCE_URI,
    { description: "Progress and, once finished, the result of a generate_sales_report task." },
    async () => ({
      contents: [{ uri: TASK_STATUS_RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: TASK_STATUS_HTML }],
    }),
  );
}
