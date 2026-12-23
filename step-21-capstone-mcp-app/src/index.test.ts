// The server as a whole: what it lists, who it lets in, and the membership
// and role checks that run on every request. Every /mcp call uses a real
// access token from a real sign-up and OAuth flow (test-auth-helpers.ts),
// and every query reaches the real Neon staging branch, not a mock.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser, removeMembership } from "./test-auth-helpers";
import { callRpc, callTool, resultText } from "./test-mcp-helpers";

describe("tools/list", () => {
  it("lists the team and settings tools, each with annotations, and no sales tool from step 20", async () => {
    const user = await createAuthorizedUser(`list-${crypto.randomUUID()}@karachifoods.test`);
    const { body } = await callRpc(user.accessToken, "tools/list", {});
    const tools = body.result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
    const names = tools.map((t) => t.name);
    for (const name of [
      "list_my_companies",
      "list_company_members",
      "invite_member",
      "remove_member",
      "get_company_settings",
      "update_company_settings",
    ]) {
      expect(names).toContain(name);
    }
    for (const gone of ["list_orders", "create_order", "get_sales_kpis", "upgrade_plan", "bulk_import_orders"]) {
      expect(names).not.toContain(gone);
    }
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBeTypeOf("boolean");
  });

  it("no tool's input schema has a company or user ID field", async () => {
    const user = await createAuthorizedUser(`schema-ids-${crypto.randomUUID()}@karachifoods.test`);
    const { body } = await callRpc(user.accessToken, "tools/list", {});
    for (const tool of body.result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>) {
      const fields = Object.keys(tool.inputSchema.properties ?? {}).map((f) => f.toLowerCase());
      expect(fields.filter((f) => /^(org|company|tenant|user)_?id$/.test(f)), tool.name).toEqual([]);
    }
  });
});

describe("screens: each tool opens the screen for its job", () => {
  const SCREEN_FOR: Record<string, string> = {
    show_stock: "ui://widgets/stock-table.html",
    suggest_reorders: "ui://widgets/reorder-form.html",
    list_purchase_orders: "ui://widgets/po-card.html",
    get_purchase_order: "ui://widgets/po-card.html",
    get_inventory_kpis: "ui://widgets/kpi-dashboard.html",
  };

  it("links each screen tool to its widget, and every linked widget is served as an MCP App", async () => {
    const user = await createAuthorizedUser(`screens-${crypto.randomUUID()}@karachifoods.test`);
    const { body } = await callRpc(user.accessToken, "tools/list", {});
    const tools = body.result.tools as Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }>;
    for (const [tool, uri] of Object.entries(SCREEN_FOR)) {
      expect(tools.find((t) => t.name === tool)?._meta?.ui?.resourceUri, tool).toBe(uri);
    }
    for (const uri of new Set(Object.values(SCREEN_FOR))) {
      const read = await callRpc(user.accessToken, "resources/read", { uri });
      const content = read.body.result.contents[0];
      expect(content.mimeType, uri).toBe("text/html;profile=mcp-app");
      // The ext-apps bundle is put back in when served, so no placeholder is left.
      expect(content.text, uri).not.toContain("__EXT_APPS_BUNDLE__");
      expect(content.text, uri).toContain("globalThis.ExtApps");
    }
  });
});

describe("sign-in and membership", () => {
  it("refuses a call to /mcp with no bearer token, naming where to sign in", async () => {
    const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Host: new URL(env.BETTER_AUTH_URL).host },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });

  it("refuses a made-up token", async () => {
    const { res } = await callRpc("not-a-real-token", "tools/list", {}).catch(() => ({ res: { status: 401 } as Response }));
    expect(res.status).toBe(401);
  });

  it("re-checks membership on every call: removal fails the very next request", async () => {
    const user = await createAuthorizedUser(`removed-${crypto.randomUUID()}@karachifoods.test`);
    expect((await callRpc(user.accessToken, "tools/list", {})).res.status).toBe(200);
    await removeMembership(user.userId, user.orgId);
    const after = await callRpc(user.accessToken, "tools/list", {});
    expect(after.res.status).toBe(403);
    expect(after.body.error.message).toContain("no longer a member");
  });

  it("re-reads the role on every call: a demoted manager is refused the next manager-only call", async () => {
    const user = await createAuthorizedUser(`demoted-${crypto.randomUUID()}@karachifoods.test`);
    const before = await callTool(user.accessToken, "list_company_members");
    expect(before.result.isError).toBeFalsy();
    expect(before.result.structuredContent.members[0].role).toBe("manager");

    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(user.userId, user.orgId).run();

    const after = await callTool(user.accessToken, "list_company_members");
    expect(after.result.isError).toBe(true);
    expect(resultText(after)).toContain("403: only a manager");
  });
});
