// Step 16, prompt 3: per-tool OAuth scopes (src/auth.ts's SCOPE_*,
// src/index.ts's needsRead/needsWrite/needsAdmin). These tests prove the
// two layers prompt 3 asks about are both real and genuinely separate:
//
//   1. The scope gate — a transport-level check of what the TOKEN was
//      granted, enforced once by the MCP SDK itself before a tool handler
//      ever runs. It rejects with a raw HTTP 403 (RFC 6750
//      insufficient_scope, with a WWW-Authenticate challenge), never a
//      JSON-RPC envelope — this is a different shape from every other
//      403 in this server, which is exactly why it's worth a direct test.
//   2. The database role check — what the CALLER currently is (admin or
//      member), re-read from D1 on every request (src/tenant.ts), already
//      covered by this step's other admin-only-tool tests. A token can
//      hold the "admin" scope and still be refused here if its user's own
//      membership row says "member" today — scope answers "is this
//      connection even allowed to attempt admin actions", not "is this
//      particular user an admin of this company".
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUserInOrg } from "./test-auth-helpers";

async function callTool(token: string, name: string, arguments_: Record<string, unknown> = {}) {
  return SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      Host: new URL(env.BETTER_AUTH_URL).host,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/call",
      params: { name, arguments: arguments_ },
    }),
  });
}

describe("per-tool scope gate: a 403 raised before any tool handler runs", () => {
  it("refuses a read-only tool to a token that never requested any of this server's scopes", async () => {
    const user = await createAuthorizedUserInOrg(`scope-none-${crypto.randomUUID()}@karachifoods.test`, undefined, "openid profile email");

    const res = await callTool(user.accessToken, "list_my_companies");

    expect(res.status).toBe(403);
    expect(res.headers.get("WWW-Authenticate")).toContain("insufficient_scope");
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("insufficient_scope");
  });

  it("lets a read-scoped token call a read tool, but still 403s it on a write tool", async () => {
    const user = await createAuthorizedUserInOrg(`scope-read-${crypto.randomUUID()}@karachifoods.test`, undefined, "openid profile email read");

    const readCall = await callTool(user.accessToken, "list_my_companies");
    expect(readCall.status).toBe(200);
    const readText = await readCall.text();
    expect(readText).toContain('"companies"');

    const writeCall = await callTool(user.accessToken, "add_to_draft", { productId: crypto.randomUUID(), quantity: 1 });
    expect(writeCall.status).toBe(403);
    expect(writeCall.headers.get("WWW-Authenticate")).toContain("insufficient_scope");
  });

  it("a token holding the admin scope is still refused by the live database role check for an admin tool, if its user is only a member there", async () => {
    const admin = await createAuthorizedUserInOrg(`scope-admin-owner-${crypto.randomUUID()}@karachifoods.test`);
    const member = await createAuthorizedUserInOrg(
      `scope-admin-member-${crypto.randomUUID()}@karachifoods.test`,
      { orgId: admin.orgId, role: "member" },
      // Requests every scope this server has, including "admin" — proving
      // the scope gate alone is not the real authority boundary here.
      "openid profile email read write admin",
    );

    const res = await callTool(member.accessToken, "list_company_members");

    // Past the scope gate (it held the scope), refused by the tool's own
    // live role check instead — a successful JSON-RPC call whose result
    // text says so, not a transport-level 403 like the two tests above.
    expect(res.status).toBe(200);
    const text = await res.text();
    const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
    const payload = JSON.parse(dataLine!.slice("data:".length).trim());
    expect(payload.result.content[0].text).toContain("403: only a company admin can list members");
  });
});
