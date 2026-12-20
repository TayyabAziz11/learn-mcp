// Registers the ui:// resources behind this server's MCP App widgets: the
// dashboard's widget library (step 19). Each widget is one tool's view,
// built from the shared components in widgets/shared/components, so the
// model composes a dashboard by choosing which tools to call.
//
// The HTML itself (React + the inlined ext-apps browser bundle) is built by
// scripts/build-widgets.ts from widgets/*/index.tsx into
// src/widgets.generated.ts; see that script for why a generated .ts module
// is used instead of a direct asset import.
//
// The descriptions are written for the model as much as for people: each
// says what the widget shows and which question it answers, so the model
// can pick between them.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  EXT_APPS_BUNDLE,
  EXT_APPS_PLACEHOLDER,
  DATA_TABLE_HTML,
  KPI_CARDS_HTML,
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  PLAN_USAGE_HTML,
  SALES_CHART_HTML,
  SALES_REPORT_HTML,
  TASK_STATUS_HTML,
} from "./widgets.generated";

export const KPI_CARDS_RESOURCE_URI = "ui://widgets/kpi-cards.html";
export const ORDERS_TABLE_RESOURCE_URI = "ui://widgets/orders-table.html";
export const DATA_TABLE_RESOURCE_URI = "ui://widgets/data-table.html";
export const SALES_CHART_RESOURCE_URI = "ui://widgets/sales-chart.html";
export const ORDER_FORM_RESOURCE_URI = "ui://widgets/order-form.html";
export const TASK_STATUS_RESOURCE_URI = "ui://widgets/task-status.html";
export const SALES_REPORT_RESOURCE_URI = "ui://widgets/sales-report.html";
export const PLAN_USAGE_RESOURCE_URI = "ui://widgets/plan-usage.html";

const WIDGETS: { name: string; uri: string; description: string; html: string }[] = [
  {
    name: "KPI Cards",
    uri: KPI_CARDS_RESOURCE_URI,
    description:
      "Headline numbers for one period (revenue, orders, average order, active customers), each with its change since the previous period. Answers 'how are we doing?'.",
    html: KPI_CARDS_HTML,
  },
  {
    name: "Orders Table",
    uri: ORDERS_TABLE_RESOURCE_URI,
    description: "Pageable table of this company's individual orders. Answers 'show me the orders…'.",
    html: ORDERS_TABLE_HTML,
  },
  {
    name: "Business Answer Table",
    uri: DATA_TABLE_RESOURCE_URI,
    description:
      "Table answering one named business question (top customers, revenue by category, average order value…). Answers short 'who / which / how many' questions.",
    html: DATA_TABLE_HTML,
  },
  {
    name: "Sales Chart",
    uri: SALES_CHART_RESOURCE_URI,
    description:
      "Bar chart of revenue broken down by month, product or customer. Answers 'chart / trend / breakdown' questions.",
    html: SALES_CHART_HTML,
  },
  {
    name: "Order Form",
    uri: ORDER_FORM_RESOURCE_URI,
    description:
      "Receipt for a new order, with editable quantities to place another, or the user's current draft order. Used for placing and reviewing orders.",
    html: ORDER_FORM_HTML,
  },
  {
    name: "Task Status",
    uri: TASK_STATUS_RESOURCE_URI,
    description:
      "Live progress of background work (a sales report run or an order import), updating until it finishes.",
    html: TASK_STATUS_HTML,
  },
  {
    name: "Sales Report",
    uri: SALES_REPORT_RESOURCE_URI,
    description: "A sales report run's status and, once finished, its totals by month, product and customer.",
    html: SALES_REPORT_HTML,
  },
  {
    name: "Plan Usage",
    uri: PLAN_USAGE_RESOURCE_URI,
    description:
      "The company's plan and this month's usage against each limit, with a link to the billing page. Answers 'what plan are we on?' and 'how much have we used?'.",
    html: PLAN_USAGE_HTML,
  },
];

// The generated module stores the ext-apps bundle once rather than inside
// every widget (see scripts/build-widgets.ts), so each widget's HTML gets
// it back here, as a function replacement because the bundle contains
// "$&"-style sequences String.replace would otherwise interpret.
function withExtApps(html: string): string {
  return html.replace(EXT_APPS_PLACEHOLDER, () => EXT_APPS_BUNDLE);
}

export function registerWidgets(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(server, widget.name, widget.uri, { description: widget.description }, async () => ({
      contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: withExtApps(widget.html) }],
    }));
  }
}
