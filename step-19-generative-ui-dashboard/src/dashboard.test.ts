// Step 19: the dashboard's widget library. Each dashboard tool must point
// at a widget the server really serves, as an MCP App resource; a typo in
// a ui:// URI would otherwise only show up as a blank card in a client.
// The widgets' data is tested where the tools are (tenant-isolation.test.ts
// for get_sales_kpis), so this file needs no Neon data, only a user.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser } from "./test-auth-helpers";

async function callMethod(token: string, method: string, params: Record<string, unknown>) {
  const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      Host: new URL(env.BETTER_AUTH_URL).host,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) throw new Error(`No "data:" line in response body:\n${text}`);
  return JSON.parse(dataLine.slice("data:".length).trim());
}

// The intent map in NOTES.md, as tool → widget.
const DASHBOARD_WIDGETS: Record<string, string> = {
  get_sales_kpis: "ui://widgets/kpi-cards.html",
  list_orders: "ui://widgets/orders-table.html",
  answer_business_question: "ui://widgets/data-table.html",
  get_sales_summary: "ui://widgets/sales-chart.html",
  create_order: "ui://widgets/order-form.html",
  view_draft: "ui://widgets/order-form.html",
  generate_sales_report: "ui://widgets/task-status.html",
  get_import_status: "ui://widgets/task-status.html",
  get_report_status: "ui://widgets/sales-report.html",
};

interface ListedTool {
  name: string;
  _meta?: { ui?: { resourceUri?: string } };
}

describe("dashboard widget library", () => {
  it("every dashboard tool names its widget, and every widget is served as an MCP App", async () => {
    const user = await createAuthorizedUser(`dashboard-${crypto.randomUUID()}@karachifoods.test`);

    const listed = await callMethod(user.accessToken, "tools/list", {});
    const tools = listed.result.tools as ListedTool[];
    for (const [name, uri] of Object.entries(DASHBOARD_WIDGETS)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, `${name} is listed`).toBeDefined();
      expect(tool?._meta?.ui?.resourceUri, `${name}'s widget`).toBe(uri);
    }

    for (const uri of new Set(Object.values(DASHBOARD_WIDGETS))) {
      const read = await callMethod(user.accessToken, "resources/read", { uri });
      const content = read.result.contents[0] as { uri: string; mimeType: string; text: string };
      expect(content.mimeType, uri).toBe("text/html;profile=mcp-app");
      // The ext-apps bundle is inlined (the iframe's CSP blocks fetching it),
      // and nothing is loaded from another origin.
      expect(content.text).toContain("globalThis.ExtApps");
      expect(content.text).not.toMatch(/<script[^>]+src=/);
    }
  }, 30000);

  it("get_sales_kpis refuses a period it doesn't support", async () => {
    const user = await createAuthorizedUser(`dashboard-period-${crypto.randomUUID()}@karachifoods.test`);
    const res = await callMethod(user.accessToken, "tools/call", {
      name: "get_sales_kpis",
      arguments: { period: "week" },
    });
    expect(Boolean(res.error) || res.result?.isError === true).toBe(true);
  });
});
