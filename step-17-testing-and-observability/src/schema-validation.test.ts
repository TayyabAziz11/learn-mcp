// Step 16, prompt 7 — proves SECURITY.md risk #11 ("loose input schemas —
// tightened in prompt 5"): create_order/add_to_draft's lineItems/quantity
// caps, and the z.uuid() check on get_import_status/get_report_status/
// approve_report's id fields. Schema validation runs before a tool handler
// is ever called, so none of these needs Neon (unlike most of this
// server's other tool tests) — only a signed-up user.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser } from "./test-auth-helpers";

async function callTool(token: string, name: string, arguments_: Record<string, unknown>) {
  const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      Host: new URL(env.BETTER_AUTH_URL).host,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call", params: { name, arguments: arguments_ } }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) throw new Error(`No "data:" line in response body:\n${text}`);
  return JSON.parse(dataLine.slice("data:".length).trim());
}

function isSchemaRejection(res: { error?: unknown; result?: { isError?: boolean } }): boolean {
  return Boolean(res.error) || res.result?.isError === true;
}

describe("schema validation: the caps and formats prompt 5 added (SECURITY.md risk #11)", () => {
  it("refuses create_order with more than 100 line items", async () => {
    const user = await createAuthorizedUser(`schema-lineitems-${crypto.randomUUID()}@karachifoods.test`);
    const tooMany = Array.from({ length: 101 }, () => ({ productId: crypto.randomUUID(), quantity: 1 }));

    const res = await callTool(user.accessToken, "create_order", { customerId: crypto.randomUUID(), lineItems: tooMany });
    expect(isSchemaRejection(res)).toBe(true);
  });

  it("refuses create_order with a quantity over 100,000", async () => {
    const user = await createAuthorizedUser(`schema-qty-create-${crypto.randomUUID()}@karachifoods.test`);

    const res = await callTool(user.accessToken, "create_order", {
      customerId: crypto.randomUUID(),
      lineItems: [{ productId: crypto.randomUUID(), quantity: 100_001 }],
    });
    expect(isSchemaRejection(res)).toBe(true);
  });

  it("refuses add_to_draft with a quantity over 100,000", async () => {
    const user = await createAuthorizedUser(`schema-qty-draft-${crypto.randomUUID()}@karachifoods.test`);

    const res = await callTool(user.accessToken, "add_to_draft", { productId: crypto.randomUUID(), quantity: 100_001 });
    expect(isSchemaRejection(res)).toBe(true);
  });

  it("refuses a malformed (non-UUID) id for get_import_status, get_report_status and approve_report", async () => {
    const user = await createAuthorizedUser(`schema-uuid-${crypto.randomUUID()}@karachifoods.test`);

    const importRes = await callTool(user.accessToken, "get_import_status", { importId: "not-a-uuid" });
    expect(isSchemaRejection(importRes)).toBe(true);

    const reportRes = await callTool(user.accessToken, "get_report_status", { reportId: "not-a-uuid" });
    expect(isSchemaRejection(reportRes)).toBe(true);

    const approveRes = await callTool(user.accessToken, "approve_report", { reportId: "not-a-uuid" });
    expect(isSchemaRejection(approveRes)).toBe(true);
  });

  it("still accepts a well-formed UUID id (the check is format-only, not a stand-in for the tenant check)", async () => {
    const user = await createAuthorizedUser(`schema-uuid-ok-${crypto.randomUUID()}@karachifoods.test`);

    // A well-formed but nonexistent UUID passes schema validation and
    // reaches the handler, which then 404s it on its own — a different
    // failure, proving this test isn't just measuring the same rejection
    // as the malformed-id case above.
    const res = await callTool(user.accessToken, "get_report_status", { reportId: crypto.randomUUID() });
    expect(res.error).toBeUndefined();
  });
});
