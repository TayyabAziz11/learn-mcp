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
  CONFIRM_HTML,
  EXT_APPS_BUNDLE,
  EXT_APPS_PLACEHOLDER,
  KPI_DASHBOARD_HTML,
  PO_CARD_HTML,
  REORDER_FORM_HTML,
  STOCK_TABLE_HTML,
} from "./widgets.generated";

export const STOCK_TABLE_RESOURCE_URI = "ui://widgets/stock-table.html";
export const REORDER_FORM_RESOURCE_URI = "ui://widgets/reorder-form.html";
export const PO_CARD_RESOURCE_URI = "ui://widgets/po-card.html";
export const KPI_DASHBOARD_RESOURCE_URI = "ui://widgets/kpi-dashboard.html";
export const CONFIRM_RESOURCE_URI = "ui://widgets/confirm.html";

// Stockroom Inventory's four screens. Each is one job's view: the model
// picks a screen by picking the tool whose description matches the
// person's intent, and these descriptions say which question each answers.
const WIDGETS: { name: string; uri: string; description: string; html: string }[] = [
  {
    name: "Stock Table",
    uri: STOCK_TABLE_RESOURCE_URI,
    description: "Products with stock on hand, reorder point and status (ok, low, out), worst first, with filters. Answers 'what's running low?'.",
    html: STOCK_TABLE_HTML,
  },
  {
    name: "Reorder Form",
    uri: REORDER_FORM_RESOURCE_URI,
    description: "What to reorder, grouped by supplier, and the purchase-order draft with editable quantities and a confirmed Submit. Answers 'what should we order?'.",
    html: REORDER_FORM_HTML,
  },
  {
    name: "Purchase Order Card",
    uri: PO_CARD_RESOURCE_URI,
    description: "Purchase orders: a list, or one order's lines, total, status and timeline, with the Approve, Reject or Confirm delivery buttons the viewer may use.",
    html: PO_CARD_HTML,
  },
  {
    name: "Inventory KPI Dashboard",
    uri: KPI_DASHBOARD_RESOURCE_URI,
    description: "The stockroom's headline numbers: stock value, items low or out, open orders by status and average delivery time. Answers 'how is the stockroom doing?'.",
    html: KPI_DASHBOARD_HTML,
  },
  {
    // Not a screen of its own: where the person confirms an action from a
    // tool that has no other screen (remove_member). The model can't
    // confirm; only the person typing here can (src/confirmations.ts).
    name: "Confirmation Card",
    uri: CONFIRM_RESOURCE_URI,
    description: "Asks the person to confirm an action by typing the word the server names, then shows what happened.",
    html: CONFIRM_HTML,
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
