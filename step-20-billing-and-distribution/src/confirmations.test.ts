// Step 16, prompt 4: sealed confirmation for destructive tools
// (src/confirmations.ts, wired into add_policy_document, remove_member and
// clear_draft in src/index.ts). confirmations.ts's own module comment
// explains why this server uses the two-call fallback as its ONLY
// confirmation mechanism (its stateless createMcpHandler can't reach the
// protocol's push-style elicitation at all) — these tests drive exactly
// that: confirm/confirmationToken as plain tool arguments.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addMembership, createAuthorizedUserInOrg } from "./test-auth-helpers";

async function callTool(token: string, name: string, arguments_: Record<string, unknown> = {}) {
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
  const payload = JSON.parse(dataLine!.slice("data:".length).trim());
  return { status: res.status, payload };
}

/** Pulls the sealed confirmationToken out of requestConfirmation's "ask"
 * text, the path for clients that show the model only the text. */
function extractToken(text: string): string {
  const match = text.match(/confirmationToken: "([^"]+)"/);
  if (!match) throw new Error(`no confirmationToken found in: ${text}`);
  return match[1];
}

describe("clear_draft: sealed two-call confirmation", () => {
  it("the first call never clears anything, and asks for a typed word plus a token", async () => {
    const user = await createAuthorizedUserInOrg(`confirm-ask-${crypto.randomUUID()}@karachifoods.test`);

    const { payload } = await callTool(user.accessToken, "clear_draft");

    const text = payload.result.content[0].text;
    expect(text).toContain('confirm: "CLEAR"');
    expect(() => extractToken(text)).not.toThrow();
    expect(text).not.toContain("Draft order cleared.");
    expect(payload.result.structuredContent).toEqual({
      cleared: false,
      confirmationRequired: true,
      message: expect.stringContaining("discards your in-progress draft"),
      requiredWord: "CLEAR",
      confirmationToken: extractToken(text),
    });
  });

  it("a client that reads only structuredContent can confirm with the token from there", async () => {
    // The step 19 ChatGPT eval: the model saw structuredContent only, so a
    // token carried just in the text never reached it.
    const user = await createAuthorizedUserInOrg(`confirm-structured-${crypto.randomUUID()}@karachifoods.test`);
    const { payload: first } = await callTool(user.accessToken, "clear_draft");
    const { requiredWord, confirmationToken } = first.result.structuredContent;

    const { payload: second } = await callTool(user.accessToken, "clear_draft", {
      confirm: requiredWord,
      confirmationToken,
    });

    expect(second.result.structuredContent).toEqual({ cleared: true });
  });

  it("the second call with the right word and token actually clears the draft", async () => {
    const user = await createAuthorizedUserInOrg(`confirm-ok-${crypto.randomUUID()}@karachifoods.test`);
    const { payload: first } = await callTool(user.accessToken, "clear_draft");
    const token = extractToken(first.result.content[0].text);

    const { payload: second } = await callTool(user.accessToken, "clear_draft", {
      confirm: "CLEAR",
      confirmationToken: token,
    });

    expect(second.result.structuredContent).toEqual({ cleared: true });
  });

  it("refuses when the typed word doesn't match", async () => {
    const user = await createAuthorizedUserInOrg(`confirm-wrongword-${crypto.randomUUID()}@karachifoods.test`);
    const { payload: first } = await callTool(user.accessToken, "clear_draft");
    const token = extractToken(first.result.content[0].text);

    const { payload: second } = await callTool(user.accessToken, "clear_draft", {
      confirm: "clear", // wrong case
      confirmationToken: token,
    });

    expect(second.result.isError).toBe(true);
    expect(second.result.content[0].text).toContain("did not match");
  });

  it("refuses a tampered token", async () => {
    const user = await createAuthorizedUserInOrg(`confirm-tamper-${crypto.randomUUID()}@karachifoods.test`);
    const { payload: first } = await callTool(user.accessToken, "clear_draft");
    const token = extractToken(first.result.content[0].text);

    const { payload: second } = await callTool(user.accessToken, "clear_draft", {
      confirm: "CLEAR",
      confirmationToken: `${token}x`,
    });

    expect(second.result.isError).toBe(true);
    expect(second.result.content[0].text).toContain("missing, altered, expired");
  });

  it("refuses a confirmation word sent with no token (state missing)", async () => {
    const user = await createAuthorizedUserInOrg(`confirm-missing-${crypto.randomUUID()}@karachifoods.test`);

    const { payload } = await callTool(user.accessToken, "clear_draft", { confirm: "CLEAR" });

    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain("no confirmationToken");
  });

  it("refuses a confirmation replayed by a user from another company", async () => {
    const owner = await createAuthorizedUserInOrg(`confirm-owner-${crypto.randomUUID()}@karachifoods.test`);
    const { payload: first } = await callTool(owner.accessToken, "clear_draft");
    const token = extractToken(first.result.content[0].text);

    // A real, valid user, but a different company: the codec's own `bind`
    // (orgId:userId) rejects this before this module's tool/argsHash check
    // ever runs.
    const otherCompanyUser = await createAuthorizedUserInOrg(`confirm-other-${crypto.randomUUID()}@lahorefoods.test`);
    const { payload: replay } = await callTool(otherCompanyUser.accessToken, "clear_draft", {
      confirm: "CLEAR",
      confirmationToken: token,
    });

    expect(replay.result.isError).toBe(true);
    expect(replay.result.content[0].text).toContain("missing, altered, expired");
  });

  it("refuses a confirmation replayed by a different member of the SAME company", async () => {
    const admin = await createAuthorizedUserInOrg(`confirm-same-admin-${crypto.randomUUID()}@karachifoods.test`);
    const { payload: first } = await callTool(admin.accessToken, "clear_draft");
    const token = extractToken(first.result.content[0].text);

    const colleague = await createAuthorizedUserInOrg(
      `confirm-same-member-${crypto.randomUUID()}@karachifoods.test`,
      { orgId: admin.orgId, role: "member" },
    );
    const { payload: replay } = await callTool(colleague.accessToken, "clear_draft", {
      confirm: "CLEAR",
      confirmationToken: token,
    });

    // Same company, but the seal is bound to the specific user who minted
    // it (bind: orgId:userId), not just the company — a teammate can't
    // finish someone else's confirmation either.
    expect(replay.result.isError).toBe(true);
    expect(replay.result.content[0].text).toContain("missing, altered, expired");
  });
});

describe("remove_member: the confirmation binds this exact call's own arguments", () => {
  it("a token minted for removing one member can't be replayed to remove a different one", async () => {
    const admin = await createAuthorizedUserInOrg(`confirm-rm-admin-${crypto.randomUUID()}@karachifoods.test`);
    const memberA = await createAuthorizedUserInOrg(`confirm-rm-a-${crypto.randomUUID()}@karachifoods.test`);
    const memberB = await createAuthorizedUserInOrg(`confirm-rm-b-${crypto.randomUUID()}@karachifoods.test`);
    await addMembership(memberA.userId, admin.orgId, "member");
    await addMembership(memberB.userId, admin.orgId, "member");

    const emailA = (await env.DB.prepare("SELECT email FROM user WHERE id = ?").bind(memberA.userId).first<{ email: string }>())!.email;
    const emailB = (await env.DB.prepare("SELECT email FROM user WHERE id = ?").bind(memberB.userId).first<{ email: string }>())!.email;

    const { payload: first } = await callTool(admin.accessToken, "remove_member", { email: emailA });
    const token = extractToken(first.result.content[0].text);

    // Same token, but arguments now target memberB instead of memberA.
    const { payload: mismatched } = await callTool(admin.accessToken, "remove_member", {
      email: emailB,
      confirm: emailB,
      confirmationToken: token,
    });

    expect(mismatched.result.isError).toBe(true);
    expect(mismatched.result.content[0].text).toContain("doesn't match the current request's own arguments");

    // The original call, correctly confirmed, still works.
    const { payload: confirmed } = await callTool(admin.accessToken, "remove_member", {
      email: emailA,
      confirm: emailA,
      confirmationToken: token,
    });
    expect(confirmed.result.structuredContent).toEqual({ removed: true });
  });
});
