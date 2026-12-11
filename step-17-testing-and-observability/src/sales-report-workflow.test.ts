// Step 13: generate_sales_report (src/sales-report-workflow.ts), driven by
// start_sales_report / get_report_status / approve_report (src/index.ts).
// The happy path drives the real tools end to end — start, poll, approve,
// poll again — so the Workflow's own steps actually run against real Neon
// data, the same way import.test.ts exercises the queue consumer for
// real rather than mocking it away. The timeout and demotion tests use
// @cloudflare/vitest-plugin's Workflow introspection to control timing
// deterministically (forcing an event timeout, and firing a mocked
// approval event directly) instead of waiting out a real multi-day clock
// or racing a real HTTP round trip against the publish step.
import { env, introspectWorkflowInstance, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser, createAuthorizedUserInOrg } from "./test-auth-helpers";
import { withTenantConnection } from "./db";
import { finalizeTotals, mergeInto, type PartialTotals } from "./sales-report-queries";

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

/** Polls get_report_status until it reaches one of `until`, or throws —
 * the Workflow's own steps run asynchronously relative to the tool call
 * that started or approved them. */
async function pollReportStatus(
  token: string,
  reportId: string,
  until: string[],
  timeoutMs = 45000,
): Promise<{ status: string; refusedReason: string | null; summary: unknown }> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await callTool(token, "get_report_status", { reportId });
    const status = result.result?.structuredContent?.status;
    if (status && until.includes(status)) return result.result.structuredContent;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for report ${reportId} to reach one of ${until}`);
}

/** Inserts one order (with one line item) for a fresh test company, inside
 * the given year — just enough for the report to have something real to
 * aggregate. Mirrors index.test.ts's seedSalesData. */
async function seedOrder(orgId: string, year: number, revenue: number): Promise<void> {
  await withTenantConnection(env.DATABASE_URL, orgId, async (client) => {
    const categoryId = crypto.randomUUID();
    const productId = crypto.randomUUID();
    const customerId = crypto.randomUUID();
    const orderId = `TEST-${crypto.randomUUID()}`;
    await client.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)", [
      orgId,
      categoryId,
      "Test Category",
    ]);
    await client.query(
      "INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ($1, $2, $3, $4, $5)",
      [orgId, productId, categoryId, "Test Product", revenue],
    );
    await client.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city, phone) VALUES ($1, $2, $3, $4, $5, $6)",
      [orgId, customerId, "Test Customer", `${orgId}@test.example`, "Karachi", "+1-000-0000"],
    );
    await client.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4)", [
      orgId,
      orderId,
      customerId,
      `${year}-06-15`,
    ]);
    await client.query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, $4, $5)",
      [orgId, orderId, productId, 1, revenue],
    );
  });
}

describe("mergeInto / finalizeTotals: pure, in-memory merging between step.do calls", () => {
  it("sums several pages' partial totals and sorts the finished report", () => {
    const totals: PartialTotals = { byMonth: {}, byProduct: {}, byCustomer: {} };
    mergeInto(totals, { byMonth: { "2026-01": 100 }, byProduct: { Widget: 60 }, byCustomer: { Ali: 100 } });
    mergeInto(totals, { byMonth: { "2026-01": 50, "2026-02": 10 }, byProduct: { Widget: 40 }, byCustomer: { Bilal: 10 } });

    const summary = finalizeTotals(totals);
    expect(summary.byMonth).toEqual([
      { label: "2026-01", revenue: 150 },
      { label: "2026-02", revenue: 10 },
    ]);
    expect(summary.byProduct).toEqual([{ label: "Widget", revenue: 100 }]);
    expect(summary.byCustomer).toEqual([
      { label: "Ali", revenue: 100 },
      { label: "Bilal", revenue: 10 },
    ]);
  });
});

describe("the full run: start, pages, save, approve, publish", () => {
  it("publishes a report once an admin approves it", async () => {
    const admin = await createAuthorizedUser(`report-full-${crypto.randomUUID()}@karachifoods.test`);
    const year = 2026;
    await seedOrder(admin.orgId, year, 500);

    const started = await callTool(admin.accessToken, "start_sales_report", { year });
    expect(started.result.isError).toBeFalsy();
    const reportId = started.result.structuredContent.reportId;

    const waiting = await pollReportStatus(admin.accessToken, reportId, ["waiting_approval", "failed", "refused"]);
    expect(waiting.status).toBe("waiting_approval");
    expect(waiting.summary).toMatchObject({
      byMonth: [{ label: "2026-06", revenue: 500 }],
      byProduct: [{ label: "Test Product", revenue: 500 }],
    });

    // The DB write that moves a report to "waiting_approval" happens
    // inside the "save-report" step, a moment before the Workflow engine
    // actually starts listening for the approval event — so the very
    // first sendEvent can land in that gap and be missed locally. A real
    // approval click wouldn't normally race the engine this tightly, but
    // the test's own polling does, so it retries a few times.
    let published: Awaited<ReturnType<typeof pollReportStatus>> | undefined;
    for (let attempt = 0; attempt < 5 && published?.status !== "published"; attempt++) {
      const current = await callTool(admin.accessToken, "get_report_status", { reportId });
      if (current.result.structuredContent.status === "published") {
        published = current.result.structuredContent;
        break;
      }
      const approved = await callTool(admin.accessToken, "approve_report", { reportId });
      expect(approved.result.isError).toBeFalsy();
      try {
        published = await pollReportStatus(admin.accessToken, reportId, ["published", "refused"], 3000);
      } catch {
        // Not yet published after this attempt's short poll — try sending
        // the approval event again.
      }
    }
    expect(published?.status).toBe("published");
  }, 60000);

  it("rejects a non-admin's attempt to approve", async () => {
    const admin = await createAuthorizedUser(`report-nonadmin-${crypto.randomUUID()}@karachifoods.test`);
    const member = await createAuthorizedUserInOrg(`report-member-${crypto.randomUUID()}@karachifoods.test`, {
      orgId: admin.orgId,
      role: "member",
    });
    await seedOrder(admin.orgId, 2026, 100);

    const started = await callTool(admin.accessToken, "start_sales_report", { year: 2026 });
    const reportId = started.result.structuredContent.reportId;
    await pollReportStatus(admin.accessToken, reportId, ["waiting_approval"]);

    const attempt = await callTool(member.accessToken, "approve_report", { reportId });
    expect(attempt.result.isError).toBe(true);
    expect(attempt.result.content[0].text).toContain("403");
  });

  it("hides a report from a user in a different company (practice question 6)", async () => {
    const admin = await createAuthorizedUser(`report-owner-${crypto.randomUUID()}@karachifoods.test`);
    const outsider = await createAuthorizedUser(`report-outsider-${crypto.randomUUID()}@karachifoods.test`);
    await seedOrder(admin.orgId, 2026, 100);

    const started = await callTool(admin.accessToken, "start_sales_report", { year: 2026 });
    const reportId = started.result.structuredContent.reportId;

    const guessed = await callTool(outsider.accessToken, "get_report_status", { reportId });
    expect(guessed.result.isError).toBe(true);
    expect(guessed.result.content[0].text).toContain("404");
  });
});

describe("authority at run time: the final publish step re-checks live, not the envelope", () => {
  it("refuses instead of publishing once the approver is no longer an admin", async () => {
    const admin = await createAuthorizedUser(`report-demoted-${crypto.randomUUID()}@karachifoods.test`);
    const secondAdmin = await createAuthorizedUserInOrg(`report-approver-${crypto.randomUUID()}@karachifoods.test`, {
      orgId: admin.orgId,
      role: "admin",
    });
    await seedOrder(admin.orgId, 2026, 250);

    const started = await callTool(admin.accessToken, "start_sales_report", { year: 2026 });
    const reportId = started.result.structuredContent.reportId;
    await pollReportStatus(admin.accessToken, reportId, ["waiting_approval"]);

    // The second admin's approval would have been valid when the report
    // reached waiting_approval — this demotion simulates them losing that
    // right before the Workflow's own publish step actually checks
    // (AGENTS.md's "Authority at run time"), rather than when
    // approve_report's own fast-fail check ran.
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?")
      .bind(secondAdmin.userId, admin.orgId)
      .run();

    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, reportId);
    await instance.modify(async (m) => {
      await m.mockEvent({ type: "report-approval", payload: { approverUserId: secondAdmin.userId } });
    });

    const result = await pollReportStatus(admin.accessToken, reportId, ["published", "refused"]);
    expect(result.status).toBe("refused");
    expect(result.refusedReason).toContain("no longer a company admin");
  });

  it("refuses instead of publishing once the report's own starter has been removed from the company", async () => {
    const starter = await createAuthorizedUser(`report-starter-removed-${crypto.randomUUID()}@karachifoods.test`);
    const approver = await createAuthorizedUserInOrg(`report-approver2-${crypto.randomUUID()}@karachifoods.test`, {
      orgId: starter.orgId,
      role: "admin",
    });
    await seedOrder(starter.orgId, 2026, 300);

    const started = await callTool(starter.accessToken, "start_sales_report", { year: 2026 });
    const reportId = started.result.structuredContent.reportId;
    await pollReportStatus(approver.accessToken, reportId, ["waiting_approval"]);

    // Simulates the user who started this report being removed from the
    // company entirely (not merely demoted) before the Workflow's own
    // publish step re-checks (AGENTS.md's "Authority at run time") — the
    // approver here is still a perfectly valid admin, so this is purely
    // about the starter's own membership having vanished in between.
    await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?")
      .bind(starter.userId, starter.orgId)
      .run();

    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, reportId);
    await instance.modify(async (m) => {
      await m.mockEvent({ type: "report-approval", payload: { approverUserId: approver.userId } });
    });

    const result = await pollReportStatus(approver.accessToken, reportId, ["published", "refused"]);
    expect(result.status).toBe("refused");
    expect(result.refusedReason).toContain("no longer a member of the company");
  });

  it("refuses instead of publishing if no approval arrives in time", async () => {
    const admin = await createAuthorizedUser(`report-timeout-${crypto.randomUUID()}@karachifoods.test`);
    await seedOrder(admin.orgId, 2026, 150);

    const started = await callTool(admin.accessToken, "start_sales_report", { year: 2026 });
    const reportId = started.result.structuredContent.reportId;

    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, reportId);
    await instance.modify(async (m) => {
      await m.forceEventTimeout({ name: "manager-approval" });
    });

    const result = await pollReportStatus(admin.accessToken, reportId, ["published", "refused"]);
    expect(result.status).toBe("refused");
    expect(result.refusedReason).toContain("no approval was received");
  });
});
