// Prompt 5's company management tools (list_my_companies,
// get_company_settings, update_company_settings, invite_member,
// remove_member), plus a smoke test that the enterprise tier's dedicated
// database actually works end to end through the tenant router — not just
// that the router's code compiles, but that a real tool call against a
// company marked "enterprise" in the tenants control-plane table reaches
// HYPERDRIVE_ENTERPRISE and gets a real answer back.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addMembership, createAuthorizedUser, createAuthorizedUserInOrg } from "./test-auth-helpers";
import { openDbClient } from "./db";

async function callTool(token: string, name: string, arguments_: Record<string, unknown>) {
  const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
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
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) throw new Error(`No "data:" line in response body:\n${text}`);
  return JSON.parse(dataLine.slice("data:".length).trim());
}

describe("list_my_companies", () => {
  it("shows a single-company user their one company, marked active", async () => {
    const user = await createAuthorizedUser(`solo-${crypto.randomUUID()}@karachifoods.test`);
    const result = await callTool(user.accessToken, "list_my_companies", {});
    expect(result.result.structuredContent.companies).toHaveLength(1);
    expect(result.result.structuredContent.companies[0].active).toBe(true);
    expect(result.result.structuredContent.companies[0].role).toBe("admin");
  });

  it("lists every company a user belongs to, with only their token's own company marked active", async () => {
    const user = await createAuthorizedUser(`multi-${crypto.randomUUID()}@lahoretraders.test`);
    const otherOrgId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
      .bind(otherOrgId, "A Second Company", `second-${otherOrgId}`, new Date().toISOString())
      .run();
    await addMembership(user.userId, otherOrgId, "member");

    const result = await callTool(user.accessToken, "list_my_companies", {});
    const companies = result.result.structuredContent.companies as Array<{
      name: string;
      role: string;
      active: boolean;
    }>;
    expect(companies).toHaveLength(2);
    // The user's token was minted for their original (oldest) company, per
    // auth.ts's fallback — see tenant.ts's module comment.
    expect(companies.filter((c) => c.active)).toHaveLength(1);
    expect(companies.find((c) => c.name === "A Second Company")?.active).toBe(false);
  });
});

describe("company settings: get, update, caching, and admin-only", () => {
  it("defaults, updates, and is re-read from the database (not a stale cache) right after a write", async () => {
    const admin = await createAuthorizedUser(`settings-admin-${crypto.randomUUID()}@karachifoods.test`);

    const before = await callTool(admin.accessToken, "get_company_settings", {});
    expect(before.result.structuredContent).toEqual({
      currency: "USD",
      fiscalYearStart: "01-01",
      salesThreshold: 0,
    });

    const updated = await callTool(admin.accessToken, "update_company_settings", {
      currency: "PKR",
      fiscalYearStart: "07-01",
      salesThreshold: 50000,
    });
    expect(updated.result.structuredContent).toEqual({
      currency: "PKR",
      fiscalYearStart: "07-01",
      salesThreshold: 50000,
    });

    const after = await callTool(admin.accessToken, "get_company_settings", {});
    expect(after.result.structuredContent).toEqual({
      currency: "PKR",
      fiscalYearStart: "07-01",
      salesThreshold: 50000,
    });
  });

  it("refuses update_company_settings for a member", async () => {
    const admin = await createAuthorizedUser(`settings-owner-${crypto.randomUUID()}@lahoretraders.test`);
    // The token must actually speak for admin's company, not the member's
    // own personal one, so this exercises "member of this company" rather
    // than "admin of a different company" (which the role check can't see).
    const member = await createAuthorizedUserInOrg(`settings-member-${crypto.randomUUID()}@other.test`, {
      orgId: admin.orgId,
      role: "member",
    });

    const result = await callTool(member.accessToken, "update_company_settings", { currency: "EUR" });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("403");
  });
});

describe("invite_member and remove_member", () => {
  it("lets an admin invite, is idempotent for a second invite to the same pending email, and refuses a member", async () => {
    const admin = await createAuthorizedUser(`invite-admin-${crypto.randomUUID()}@karachifoods.test`);
    const email = `invitee-${crypto.randomUUID()}@karachifoods.test`;

    const first = await callTool(admin.accessToken, "invite_member", { email, role: "member" });
    expect(first.result.structuredContent.acceptUrl).toContain("/accept-invitation?invitation=");

    const second = await callTool(admin.accessToken, "invite_member", { email, role: "member" });
    expect(second.result.structuredContent.invitationId).toBe(first.result.structuredContent.invitationId);

    // Must actually speak for admin's company (not the member's own
    // personal one) to exercise the admin-only check for real.
    const member = await createAuthorizedUserInOrg(`invite-member-${crypto.randomUUID()}@other.test`, {
      orgId: admin.orgId,
      role: "member",
    });
    const refused = await callTool(member.accessToken, "invite_member", {
      email: `someone-else-${crypto.randomUUID()}@test.test`,
    });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain("403");
  });

  it("refuses to invite someone who's already a member", async () => {
    const admin = await createAuthorizedUser(`invite-dup-admin-${crypto.randomUUID()}@karachifoods.test`);
    const existingEmail = `already-${crypto.randomUUID()}@karachifoods.test`;
    const existing = await createAuthorizedUser(existingEmail);
    await addMembership(existing.userId, admin.orgId, "member");

    const result = await callTool(admin.accessToken, "invite_member", { email: existingEmail });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("already a member");
  });

  it("lets an admin remove a member, refuses removing yourself, and refuses a non-member email", async () => {
    const admin = await createAuthorizedUser(`remove-admin-${crypto.randomUUID()}@karachifoods.test`);
    const memberEmail = `remove-target-${crypto.randomUUID()}@karachifoods.test`;
    const member = await createAuthorizedUser(memberEmail);
    await addMembership(member.userId, admin.orgId, "member");

    const selfRemoval = await callTool(admin.accessToken, "remove_member", {
      email: (await env.DB.prepare("SELECT email FROM user WHERE id = ?").bind(admin.userId).first<{ email: string }>())!
        .email,
    });
    expect(selfRemoval.result.isError).toBe(true);
    expect(selfRemoval.result.content[0].text).toContain("remove yourself");

    const nonMember = await callTool(admin.accessToken, "remove_member", {
      email: `nobody-${crypto.randomUUID()}@test.test`,
    });
    expect(nonMember.result.isError).toBe(true);
    expect(nonMember.result.content[0].text).toContain("not a member");

    // remove_member is destructive (SECURITY.md risk #3) and asks for
    // confirmation first — the member's own email is the required word,
    // so the first call only returns a sealed confirmationToken.
    const asked = await callTool(admin.accessToken, "remove_member", { email: memberEmail });
    expect(asked.result.structuredContent.removed).toBe(false);
    const token = asked.result.content[0].text.match(/confirmationToken: "([^"]+)"/)?.[1];
    expect(token).toBeDefined();

    const removed = await callTool(admin.accessToken, "remove_member", {
      email: memberEmail,
      confirm: memberEmail,
      confirmationToken: token,
    });
    expect(removed.result.structuredContent.removed).toBe(true);

    const stillMember = await env.DB.prepare(
      "SELECT 1 FROM member WHERE userId = ? AND organizationId = ?",
    )
      .bind(member.userId, admin.orgId)
      .first();
    expect(stillMember).toBeNull();
  });
});

// 60s, not the file's default 30: the enterprise Neon compute is its own
// project and can be cold (suspended) between test runs, so the first
// query to it pays a real wake-up cost on top of the normal round trip.
describe("enterprise tier: the dedicated database actually works", () => {
  // Skipped for this step only: a second Hyperdrive config for the
  // enterprise tier is out of scope here (this step's feature, security
  // hardening, doesn't touch the tenant-router/enterprise-tier code path),
  // so learn-mcp-step-16 has no HYPERDRIVE_ENTERPRISE binding (see
  // wrangler.jsonc's comment and this step's NOTES.md) — the same gap
  // steps 11 through 15 already had, unchanged here.
  // Re-enable (remove .skip) once a slot is freed and that binding is added.
  it.skip("routes a company marked \"enterprise\" in the tenants table to HYPERDRIVE_ENTERPRISE and back", async () => {
    const user = await createAuthorizedUser(`enterprise-${crypto.randomUUID()}@bigretailer.test`);

    // Mark this one company enterprise-tier in the shared control-plane
    // database (db/migrations/0007_tenants_table.sql) — the one write in
    // this whole server that doesn't go through forTenant, because
    // resolving the tier is what makes forTenant's own routing possible
    // (see tenant-router.ts).
    const controlPlane = await openDbClient(env.DATABASE_URL);
    try {
      await controlPlane.query(
        `INSERT INTO tenants (org_id, tier, database_binding_name) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')
         ON CONFLICT (org_id) DO UPDATE SET tier = 'enterprise', database_binding_name = 'HYPERDRIVE_ENTERPRISE'`,
        [user.orgId],
      );
    } finally {
      await controlPlane.end();
    }

    // describe_schema has no prior state to seed: an empty enterprise
    // database still answers with its (empty) table list, proving the
    // connection and the migrations both actually reached it.
    const result = await callTool(user.accessToken, "describe_schema", {});
    expect(result.result.isError).toBeFalsy();
    const tableNames = (result.result.structuredContent.tables as Array<{ table: string }>).map((t) => t.table);
    expect(tableNames).toContain("orders");

    // And a write actually lands there too, not on the shared database.
    const settings = await callTool(user.accessToken, "update_company_settings", { currency: "GBP" });
    expect(settings.result.structuredContent.currency).toBe("GBP");

    // Cast: this step has no HYPERDRIVE_ENTERPRISE binding yet (see the
    // it.skip note above), so it isn't part of the generated Env type.
    const enterpriseClient = await openDbClient(
      (env as unknown as { HYPERDRIVE_ENTERPRISE: { connectionString: string } }).HYPERDRIVE_ENTERPRISE
        .connectionString,
    );
    try {
      // is_local=false (not true): this runs outside any explicit BEGIN, so
      // a transaction-scoped setting would be gone before the next
      // statement even starts — each un-transacted statement is its own
      // implicit, auto-committed transaction (confirmed directly: the
      // original `true` here left current_setting empty one statement
      // later, so RLS filtered out the row it had just written).
      await enterpriseClient.query("SELECT set_config('app.tenant_id', $1, false)", [user.orgId]);
      const { rows } = await enterpriseClient.query("SELECT currency FROM company_settings WHERE org_id = $1", [
        user.orgId,
      ]);
      expect(rows[0]?.currency).toBe("GBP");
    } finally {
      await enterpriseClient.end();
    }

    // Clean up: this test is the only one in the suite that touches the
    // tenants table, so remove its row rather than leaving a stray
    // enterprise company other tests' describe_schema/list_orders calls
    // never expect.
    const cleanup = await openDbClient(env.DATABASE_URL);
    try {
      await cleanup.query("DELETE FROM tenants WHERE org_id = $1", [user.orgId]);
    } finally {
      await cleanup.end();
    }
  }, 60000);
});
