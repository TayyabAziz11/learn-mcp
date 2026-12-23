// The sealed two-call confirmation (src/confirmations.ts) that every
// destructive tool goes through, tested on remove_member. This server's
// stateless handler can't push an elicitation to the client, so the
// confirmation is two plain calls: the first returns a sealed
// confirmationToken bound to the company, user, tool, arguments and an
// expiry; the second sends it back with the typed confirmation word.
// Since step 21's eval the token goes only to the widget, in the result's
// _meta, so the model can't send the second call by itself.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addMembership, createAuthorizedUser, createAuthorizedUserInOrg } from "./test-auth-helpers";
import { callTool } from "./test-mcp-helpers";

/** The sealed token from an "ask" result's _meta, where the widget reads it. */
// any: a raw JSON-RPC result, as callTool returns it.
function extractToken(result: any): string {
  const token = result?._meta?.["stockroom/confirmation"]?.token;
  if (typeof token !== "string") throw new Error(`no confirmation token in _meta: ${JSON.stringify(result?._meta)}`);
  return token;
}

async function emailOf(userId: string): Promise<string> {
  return (await env.DB.prepare("SELECT email FROM user WHERE id = ?").bind(userId).first<{ email: string }>())!.email;
}

async function stillMember(userId: string, orgId: string): Promise<boolean> {
  return (await env.DB.prepare("SELECT 1 FROM member WHERE userId = ? AND organizationId = ?").bind(userId, orgId).first()) !== null;
}

/** A manager's company with one staff member to remove. */
async function companyWithStaff(label: string) {
  const manager = await createAuthorizedUser(`confirm-${label}-mgr-${crypto.randomUUID()}@karachifoods.test`);
  const staff = await createAuthorizedUser(`confirm-${label}-staff-${crypto.randomUUID()}@karachifoods.test`);
  await addMembership(staff.userId, manager.orgId, "member");
  return { manager, staff, staffEmail: await emailOf(staff.userId) };
}

describe("remove_member: sealed two-call confirmation", () => {
  it("the first call removes nothing, asks for a typed word, and never shows the model the token", async () => {
    const { manager, staff, staffEmail } = await companyWithStaff("ask");
    const first = await callTool(manager.accessToken, "remove_member", { email: staffEmail });
    expect(first.result.structuredContent.removed).toBe(false);
    expect(first.result.structuredContent.requiredWord).toBe(staffEmail);
    expect(first.result.content[0].text).toContain(staffEmail);
    expect(await stillMember(staff.userId, manager.orgId)).toBe(true);

    // Step 21's eval, prompt 13: with the token in the text, the model sent
    // the word and the token itself. What the model reads must not hold it:
    // the token is only in _meta, for the widget.
    const token = extractToken(first.result);
    expect(JSON.stringify(first.result.content)).not.toContain(token);
    expect(JSON.stringify(first.result.structuredContent)).not.toContain(token);
    expect(first.result.structuredContent).not.toHaveProperty("confirmationToken");
    expect(first.result._meta["stockroom/confirmation"]).toMatchObject({ tool: "remove_member", arguments: { email: staffEmail } });
  });

  it("the confirmation card confirms with the token and arguments from _meta", async () => {
    const { manager, staff, staffEmail } = await companyWithStaff("structured");
    const first = await callTool(manager.accessToken, "remove_member", { email: staffEmail });
    const meta = first.result._meta["stockroom/confirmation"];
    const done = await callTool(manager.accessToken, meta.tool, {
      ...meta.arguments,
      confirm: staffEmail,
      confirmationToken: meta.token,
    });
    expect(done.result.structuredContent).toEqual({ removed: true });
    expect(await stillMember(staff.userId, manager.orgId)).toBe(false);
  });

  it("refuses when the typed word doesn't match", async () => {
    const { manager, staff, staffEmail } = await companyWithStaff("word");
    const first = await callTool(manager.accessToken, "remove_member", { email: staffEmail });
    const wrong = await callTool(manager.accessToken, "remove_member", {
      email: staffEmail,
      confirm: "yes",
      confirmationToken: extractToken(first.result),
    });
    expect(wrong.result.isError).toBe(true);
    expect(await stillMember(staff.userId, manager.orgId)).toBe(true);
  });

  it("refuses a tampered token", async () => {
    const { manager, staff, staffEmail } = await companyWithStaff("tamper");
    const first = await callTool(manager.accessToken, "remove_member", { email: staffEmail });
    const token = extractToken(first.result);
    const tampered = token.slice(0, -2) + (token.endsWith("A") ? "BB" : "AA");
    const res = await callTool(manager.accessToken, "remove_member", { email: staffEmail, confirm: staffEmail, confirmationToken: tampered });
    expect(res.result.isError).toBe(true);
    expect(await stillMember(staff.userId, manager.orgId)).toBe(true);
  });

  it("refuses a confirmation word sent with no token", async () => {
    const { manager, staff, staffEmail } = await companyWithStaff("notoken");
    const res = await callTool(manager.accessToken, "remove_member", { email: staffEmail, confirm: staffEmail });
    expect(res.result.isError ?? res.result.structuredContent.removed === false).toBeTruthy();
    expect(await stillMember(staff.userId, manager.orgId)).toBe(true);
  });

  it("refuses a token replayed by another manager of the same company", async () => {
    const { manager, staff, staffEmail } = await companyWithStaff("samecompany");
    const secondManager = await createAuthorizedUserInOrg(`confirm-mgr2-${crypto.randomUUID()}@karachifoods.test`, {
      orgId: manager.orgId,
      role: "admin",
    });
    const first = await callTool(manager.accessToken, "remove_member", { email: staffEmail });
    const replay = await callTool(secondManager.accessToken, "remove_member", {
      email: staffEmail,
      confirm: staffEmail,
      confirmationToken: extractToken(first.result),
    });
    expect(replay.result.isError).toBe(true);
    expect(replay.result.content[0].text).toContain("missing, altered, expired");
    expect(await stillMember(staff.userId, manager.orgId)).toBe(true);
  });

  it("refuses a token replayed by a manager of another company", async () => {
    const { manager, staffEmail } = await companyWithStaff("othercompany");
    const outsider = await createAuthorizedUser(`confirm-outsider-${crypto.randomUUID()}@lahoretraders.test`);
    const first = await callTool(manager.accessToken, "remove_member", { email: staffEmail });
    const replay = await callTool(outsider.accessToken, "remove_member", {
      email: staffEmail,
      confirm: staffEmail,
      confirmationToken: extractToken(first.result),
    });
    // The outsider's company doesn't have this member, so it is refused
    // before the token is even checked; either way nothing is removed.
    expect(replay.result.isError).toBe(true);
  });

  it("a token minted for removing one member can't be replayed to remove a different one", async () => {
    const { manager, staff, staffEmail } = await companyWithStaff("args");
    const other = await createAuthorizedUser(`confirm-args-b-${crypto.randomUUID()}@karachifoods.test`);
    await addMembership(other.userId, manager.orgId, "member");
    const otherEmail = await emailOf(other.userId);

    const first = await callTool(manager.accessToken, "remove_member", { email: staffEmail });
    const token = extractToken(first.result);
    const mismatched = await callTool(manager.accessToken, "remove_member", { email: otherEmail, confirm: otherEmail, confirmationToken: token });
    expect(mismatched.result.isError).toBe(true);
    expect(mismatched.result.content[0].text).toContain("doesn't match the current request's own arguments");
    expect(await stillMember(other.userId, manager.orgId)).toBe(true);

    const confirmed = await callTool(manager.accessToken, "remove_member", { email: staffEmail, confirm: staffEmail, confirmationToken: token });
    expect(confirmed.result.structuredContent).toEqual({ removed: true });
    expect(await stillMember(staff.userId, manager.orgId)).toBe(false);
  });
});
