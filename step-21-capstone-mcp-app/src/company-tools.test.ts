// The team and company tools (list_my_companies, list_company_members,
// invite_member, remove_member, get_company_settings and
// update_company_settings), with the manager and staff roles.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addMembership, createAuthorizedUser, createAuthorizedUserInOrg } from "./test-auth-helpers";
import { callTool } from "./test-mcp-helpers";

describe("list_my_companies", () => {
  it("shows a single-company user their one company, marked active", async () => {
    const user = await createAuthorizedUser(`solo-${crypto.randomUUID()}@karachifoods.test`);
    const result = await callTool(user.accessToken, "list_my_companies", {});
    expect(result.result.structuredContent.companies).toHaveLength(1);
    expect(result.result.structuredContent.companies[0].active).toBe(true);
    expect(result.result.structuredContent.companies[0].role).toBe("manager");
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

describe("company settings: get, update, and managers only", () => {
  it("starts from the defaults, then updates and reads back the new values", async () => {
    const manager = await createAuthorizedUser(`settings-manager-${crypto.randomUUID()}@karachifoods.test`);

    const before = await callTool(manager.accessToken, "get_company_settings");
    expect(before.result.structuredContent).toEqual({ currency: "USD", approvalThreshold: 500, reminderIntervalHours: 24 });

    const updated = await callTool(manager.accessToken, "update_company_settings", {
      currency: "PKR",
      approvalThreshold: 50000,
      reminderIntervalHours: 48,
    });
    expect(updated.result.structuredContent).toEqual({ currency: "PKR", approvalThreshold: 50000, reminderIntervalHours: 48 });

    // Only the field sent changes.
    await callTool(manager.accessToken, "update_company_settings", { reminderIntervalHours: 12 });
    const after = await callTool(manager.accessToken, "get_company_settings");
    expect(after.result.structuredContent).toEqual({ currency: "PKR", approvalThreshold: 50000, reminderIntervalHours: 12 });
  });

  it("refuses update_company_settings for staff, and lets staff read the settings", async () => {
    const manager = await createAuthorizedUser(`settings-owner-${crypto.randomUUID()}@lahoretraders.test`);
    // The token speaks for the manager's company, so this tests "staff in
    // this company", not "manager of another company".
    const staff = await createAuthorizedUserInOrg(`settings-staff-${crypto.randomUUID()}@other.test`, {
      orgId: manager.orgId,
      role: "member",
    });

    const refused = await callTool(staff.accessToken, "update_company_settings", { currency: "EUR" });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain("only a manager");

    const read = await callTool(staff.accessToken, "get_company_settings");
    expect(read.result.structuredContent.currency).toBe("USD");
  });

  it("refuses settings outside their bounds before the tool runs", async () => {
    const manager = await createAuthorizedUser(`settings-bounds-${crypto.randomUUID()}@karachifoods.test`);
    for (const bad of [{ currency: "usd" }, { approvalThreshold: -1 }, { reminderIntervalHours: 0 }, { reminderIntervalHours: 169 }, {}]) {
      const res = await callTool(manager.accessToken, "update_company_settings", bad);
      expect(res.error ?? res.result?.isError, JSON.stringify(bad)).toBeTruthy();
    }
    const after = await callTool(manager.accessToken, "get_company_settings");
    expect(after.result.structuredContent.currency).toBe("USD");
  });
});

describe("invite_member and remove_member", () => {
  it("lets a manager invite, is idempotent for a second invite to the same pending email, and refuses staff", async () => {
    const admin = await createAuthorizedUser(`invite-admin-${crypto.randomUUID()}@karachifoods.test`);
    const email = `invitee-${crypto.randomUUID()}@karachifoods.test`;

    const first = await callTool(admin.accessToken, "invite_member", { email, role: "staff" });
    expect(first.result.structuredContent.acceptUrl).toContain("/accept-invitation?invitation=");

    const second = await callTool(admin.accessToken, "invite_member", { email, role: "staff" });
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
    const token = asked.result._meta?.["stockroom/confirmation"]?.token;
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


describe("invite_member: the role names map to the organization plugin's", () => {
  it("stores a manager invitation as admin and a staff invitation as member", async () => {
    const manager = await createAuthorizedUser(`invite-roles-${crypto.randomUUID()}@karachifoods.test`);
    const asManager = await callTool(manager.accessToken, "invite_member", { email: `m-${crypto.randomUUID()}@k.test`, role: "manager" });
    const asStaff = await callTool(manager.accessToken, "invite_member", { email: `s-${crypto.randomUUID()}@k.test` });
    const roleOf = async (id: string) =>
      (await env.DB.prepare("SELECT role FROM invitation WHERE id = ?").bind(id).first<{ role: string }>())?.role;
    expect(await roleOf(asManager.result.structuredContent.invitationId)).toBe("admin");
    expect(await roleOf(asStaff.result.structuredContent.invitationId)).toBe("member");
  });
});
