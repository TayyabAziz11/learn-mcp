// Step 10, prompt 5: the shared monthly-sales-review skill and the
// per-company company-playbook skill, served through the Skills over MCP
// extension (src/skills.ts). Tenant isolation here means the same thing
// AGENTS.md requires everywhere else: one company's admin-written playbook
// must never reach another company's users, through any of skills/list,
// skills/get or resources/read — and only an admin may change it.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser, createAuthorizedUserInOrg } from "./test-auth-helpers";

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

async function callTool(token: string, name: string, arguments_: Record<string, unknown>) {
  return callMethod(token, "tools/call", { name, arguments: arguments_ });
}

const COMPANY_PLAYBOOK_URI = "skill://company-playbook/SKILL.md";
const MONTHLY_SALES_REVIEW_URI = "skill://monthly-sales-review/SKILL.md";

describe("skills/list", () => {
  it("lists both skills", async () => {
    const admin = await createAuthorizedUser(`skills-list-${crypto.randomUUID()}@karachifoods.test`);
    const result = await callMethod(admin.accessToken, "skills/list", {});
    const uris = result.result.skills.map((s: { uri: string }) => s.uri);
    expect(uris).toContain(MONTHLY_SALES_REVIEW_URI);
    expect(uris).toContain(COMPANY_PLAYBOOK_URI);
    // The extension only echoes ttlMs/cacheScope on the wire for a request
    // classified as "modern" (an MCP-Protocol-Version header plus a body
    // _meta envelope claim) — this test harness, like the rest of this
    // file, calls the raw legacy JSON-RPC shape every other test here
    // uses, so that field is absent regardless. The private default itself
    // (src/skills.ts never passes a cacheHint) isn't conditional on that;
    // it's set unconditionally in the SkillsExtension constructor.
  });

  it("never lets one company's playbook content leak into another's skills/list", async () => {
    const admin = await createAuthorizedUser(`skills-a-${crypto.randomUUID()}@karachifoods.test`);
    await callTool(admin.accessToken, "update_company_playbook", {
      salesTargets: "Karachi Foods: $50,000/month",
    });

    const otherAdmin = await createAuthorizedUser(`skills-b-${crypto.randomUUID()}@lahoretraders.test`);
    const result = await callMethod(otherAdmin.accessToken, "skills/list", {});
    const playbook = result.result.skills.find((s: { uri: string }) => s.uri === COMPANY_PLAYBOOK_URI);
    expect(playbook).toBeDefined();
    // Fetch its actual content (the entry itself carries only a digest, not
    // the text) and confirm the other company's number never appears.
    const read = await callMethod(otherAdmin.accessToken, "resources/read", { uri: COMPANY_PLAYBOOK_URI });
    const text = read.result.contents[0].text as string;
    expect(text).not.toContain("50,000");
    expect(text).not.toContain("Karachi Foods");
  });
});

describe("skills/get and resources/read: per-company isolation", () => {
  it("each company's skills/get and resources/read return only its own playbook text", async () => {
    const adminA = await createAuthorizedUser(`skills-get-a-${crypto.randomUUID()}@karachifoods.test`);
    await callTool(adminA.accessToken, "update_company_playbook", {
      salesTargets: "Grow citrus exports by 20%",
      productTerms: "Net 30 for returning customers",
    });

    const adminB = await createAuthorizedUser(`skills-get-b-${crypto.randomUUID()}@lahoretraders.test`);
    await callTool(adminB.accessToken, "update_company_playbook", {
      salesTargets: "Hold steady, focus on margin",
    });

    const getA = await callMethod(adminA.accessToken, "skills/get", { uri: COMPANY_PLAYBOOK_URI });
    const getB = await callMethod(adminB.accessToken, "skills/get", { uri: COMPANY_PLAYBOOK_URI });
    // Settings differ, so the fixed-size digest the extension computes from
    // each company's rendered SKILL.md must differ too.
    expect(getA.result.skill.resources[0].digest).not.toBe(getB.result.skill.resources[0].digest);

    const readA = await callMethod(adminA.accessToken, "resources/read", { uri: COMPANY_PLAYBOOK_URI });
    const readB = await callMethod(adminB.accessToken, "resources/read", { uri: COMPANY_PLAYBOOK_URI });
    const textA = readA.result.contents[0].text as string;
    const textB = readB.result.contents[0].text as string;
    expect(textA).toContain("Grow citrus exports by 20%");
    expect(textA).toContain("Net 30 for returning customers");
    expect(textA).not.toContain("Hold steady");
    expect(textB).toContain("Hold steady, focus on margin");
    expect(textB).not.toContain("Grow citrus exports");
    expect(textB).not.toContain("Net 30 for returning customers");
  });

  it("the same two companies' monthly-sales-review skill is identical (it's shared, not per-company)", async () => {
    const adminA = await createAuthorizedUser(`skills-shared-a-${crypto.randomUUID()}@karachifoods.test`);
    const adminB = await createAuthorizedUser(`skills-shared-b-${crypto.randomUUID()}@lahoretraders.test`);
    const getA = await callMethod(adminA.accessToken, "skills/get", { uri: MONTHLY_SALES_REVIEW_URI });
    const getB = await callMethod(adminB.accessToken, "skills/get", { uri: MONTHLY_SALES_REVIEW_URI });
    expect(getA.result.skill.resources[0].digest).toBe(getB.result.skill.resources[0].digest);
  });
});

describe("update_company_playbook: admin-only, and the digest changes on write", () => {
  it("refuses a non-admin caller", async () => {
    const admin = await createAuthorizedUser(`playbook-admin-${crypto.randomUUID()}@karachifoods.test`);
    const member = await createAuthorizedUserInOrg(`playbook-member-${crypto.randomUUID()}@example.test`, {
      orgId: admin.orgId,
      role: "member",
    });
    const result = await callTool(member.accessToken, "update_company_playbook", {
      salesTargets: "Should be refused",
    });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("403");
  });

  it("changes the skill's digest, so a client that already loaded it sees new content", async () => {
    const admin = await createAuthorizedUser(`playbook-digest-${crypto.randomUUID()}@karachifoods.test`);
    const before = await callMethod(admin.accessToken, "skills/get", { uri: COMPANY_PLAYBOOK_URI });

    await callTool(admin.accessToken, "update_company_playbook", { signOffSteps: "VP must approve over $10k" });

    const after = await callMethod(admin.accessToken, "skills/get", { uri: COMPANY_PLAYBOOK_URI });
    expect(after.result.skill.resources[0].digest).not.toBe(before.result.skill.resources[0].digest);
  });

  it("rejects text over the length limit", async () => {
    const admin = await createAuthorizedUser(`playbook-toolong-${crypto.randomUUID()}@karachifoods.test`);
    const result = await callTool(admin.accessToken, "update_company_playbook", {
      salesTargets: "x".repeat(2001),
    });
    expect(result.error ?? result.result?.isError).toBeTruthy();
  });
});
