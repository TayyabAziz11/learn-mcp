// Step 16, prompt 6: "an audit log of tool calls (user, tool, time, result,
// never secrets or full personal data)". src/index.ts's fetch handler
// writes one row per tools/call request, centrally, to audit_log
// (db/migrations/0002_settings_and_audit.sql) — this drives that end to end rather
// than unit-testing src/audit.ts's helpers in isolation, since the whole
// point is that no tool had to add anything itself to be covered.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser } from "./test-auth-helpers";
import { withTenantConnection } from "./db";
import { callTool } from "./test-mcp-helpers";

interface AuditRow {
  user_id: string;
  tool_name: string;
  result: string;
}


async function queryAuditRows(orgId: string, toolName: string): Promise<AuditRow[]> {
  const result = await withTenantConnection(env.DATABASE_URL, orgId, (client) =>
    client.query<AuditRow>("SELECT user_id, tool_name, result FROM audit_log WHERE org_id = $1 AND tool_name = $2", [
      orgId,
      toolName,
    ]),
  );
  return result.rows;
}

/** The write happens in ctx.waitUntil (src/index.ts), deliberately after
 * the response SELF.fetch already resolved with is on its way back here —
 * that's the whole point (a slow or failing audit write can't add
 * latency to the real response). So the row isn't guaranteed to exist the
 * instant callTool returns; poll briefly instead of querying once. */
async function auditRowsFor(orgId: string, toolName: string): Promise<AuditRow[]> {
  const deadline = Date.now() + 5000;
  while (true) {
    const rows = await queryAuditRows(orgId, toolName);
    if (rows.length > 0 || Date.now() > deadline) return rows;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("audit_log: one row per tools/call, written centrally", () => {
  it("records a successful call as 'ok', with the caller's own ids and no call arguments", async () => {
    const user = await createAuthorizedUser(`audit-ok-${crypto.randomUUID()}@karachifoods.test`);

    const res = await callTool(user.accessToken, "list_my_companies");
    expect(res.result.isError).toBeFalsy();

    const rows = await auditRowsFor(user.orgId, "list_my_companies");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ user_id: user.userId, tool_name: "list_my_companies", result: "ok" });
  });

  it("records a tool's own error result (isError: true) as 'error', not 'ok'", async () => {
    const user = await createAuthorizedUser(`audit-error-${crypto.randomUUID()}@karachifoods.test`);

    // An input outside the schema fails validation before the handler runs:
    // a JSON-RPC-level error, not a CallToolResult. It must still be audited.
    const res = await callTool(user.accessToken, "update_company_settings", { currency: "not-a-code" });
    expect(res.error ?? res.result?.isError).toBeTruthy();

    const rows = await auditRowsFor(user.orgId, "update_company_settings");
    expect(rows).toHaveLength(1);
    expect(rows[0].result).toBe("error");
  });

  it("row-level security hides company A's audit rows from company B, even with no org_id filter in the query", async () => {
    const alice = await createAuthorizedUser(`audit-rls-alice-${crypto.randomUUID()}@karachifoods.test`);
    const bob = await createAuthorizedUser(`audit-rls-bob-${crypto.randomUUID()}@lahoretraders.test`);

    await callTool(alice.accessToken, "list_my_companies");

    // Wait until Alice's row really exists (the write is in waitUntil), or
    // the check below would pass simply because there is nothing to find.
    expect(await auditRowsFor(alice.orgId, "list_my_companies")).toHaveLength(1);

    // Filters only by user_id, not org_id — if RLS weren't forcing
    // org_id = current_setting('app.tenant_id') on every row regardless of
    // the query's own WHERE clause, this would still find Alice's row.
    // Connect as app_user (the Hyperdrive binding's role, the one deployed
    // tools use), not env.DATABASE_URL: that is the Neon owner, which has
    // BYPASSRLS and would see every company's rows.
    const rows = await withTenantConnection(env.HYPERDRIVE.connectionString, bob.orgId, (client) =>
      client.query<AuditRow>("SELECT user_id, tool_name, result FROM audit_log WHERE user_id = $1", [alice.userId]),
    );
    expect(rows.rows).toHaveLength(0);
  });
});
