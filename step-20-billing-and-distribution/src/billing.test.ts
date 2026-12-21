// Step 20, build prompt 5: proving the billing can't be tricked. Each test
// attacks one rule from prompts 3 and 4:
//   - only a company's admin can start an upgrade;
//   - a Stripe event changes only the company this server recorded for it,
//     whatever its metadata says;
//   - the same event twice changes the plan once, and an older event can't
//     undo a newer one;
//   - canceling a stray second subscription doesn't drop a company that
//     still pays, and a company that pays gets no second checkout;
//   - calls arriving together can't go past a monthly limit;
//   - a cancellation stops queued work at its next run-time check.
//
// Webhook events are signed here exactly as Stripe signs them
// (t=<timestamp>,v1=HMAC-SHA256("<t>.<body>") keyed with the endpoint's
// signing secret), with the test STRIPE_WEBHOOK_SECRET from .dev.vars, so
// they pass through the real signature check. Nothing here calls Stripe.
import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  introspectWorkflowInstance,
  SELF,
} from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "./index";
import { withTenantConnection } from "./db";
import { getCompanyPlan, recordCheckoutSession, setStripeCustomer, type CompanyPlan } from "./billing-queries";
import { getImportStatus, type ImportBatchMessage } from "./import";
import { startCheckout } from "./billing/checkout";
import { createAuthorizedUser, createAuthorizedUserInOrg, setTestPlan } from "./test-auth-helpers";

const host = new URL(env.BETTER_AUTH_URL).host;

/** Calls one tool. The plan gate answers a refused call with plain JSON,
 * and the MCP handler answers with an SSE "data:" line, so read both. */
async function callTool(token: string, name: string, arguments_: Record<string, unknown> = {}) {
  const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      Host: host,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call", params: { name, arguments: arguments_ } }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const payload = JSON.parse(dataLine ? dataLine.slice("data:".length).trim() : text);
  return payload.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  };
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Sends a Stripe-shaped event to /stripe/webhook, signed like Stripe does. */
async function sendStripeEvent(event: Record<string, unknown>, secret = env.STRIPE_WEBHOOK_SECRET) {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const signature = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)));
  const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/stripe/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": `t=${t},v1=${signature}`, Host: host },
    body,
  });
  return { status: res.status, body: (await res.json()) as { applied?: boolean } };
}

function stripeEvent(type: string, object: Record<string, unknown>, created = Math.floor(Date.now() / 1000)) {
  return {
    id: `evt_test_${crypto.randomUUID().replaceAll("-", "")}`,
    object: "event",
    api_version: "2025-01-01",
    created,
    livemode: false,
    type,
    data: { object },
  };
}

function checkoutCompleted(sessionId: string, customerId: string, metadata: Record<string, string> = {}) {
  return stripeEvent("checkout.session.completed", {
    id: sessionId,
    object: "checkout.session",
    mode: "subscription",
    payment_status: "paid",
    customer: customerId,
    subscription: `sub_test_${crypto.randomUUID().slice(0, 8)}`,
    metadata,
    client_reference_id: metadata.orgId ?? null,
  });
}

function subscriptionUpdated(customerId: string, lookupKey: string, created: number) {
  return stripeEvent(
    "customer.subscription.updated",
    {
      id: `sub_test_${customerId}`,
      object: "subscription",
      customer: customerId,
      status: "active",
      items: { object: "list", data: [{ id: "si_test", price: { id: "price_test", lookup_key: lookupKey } }] },
    },
    created,
  );
}

function subscriptionDeleted(customerId: string, subscriptionId: string) {
  return stripeEvent("customer.subscription.deleted", {
    id: subscriptionId,
    object: "subscription",
    customer: customerId,
    status: "canceled",
    items: { object: "list", data: [{ id: "si_test", price: { id: "price_test", lookup_key: "stockroom_pro_monthly" } }] },
  });
}

async function planOf(orgId: string): Promise<CompanyPlan> {
  return withTenantConnection(env.DATABASE_URL, orgId, (client) => getCompanyPlan(client, orgId));
}

/** Records, as checkout.ts would, a Stripe customer for the company and a
 * Checkout session for `planId`, without calling Stripe. */
async function recordCheckout(orgId: string, userId: string, planId: "pro" | "team") {
  const customerId = `cus_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`;
  const sessionId = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
  await withTenantConnection(env.DATABASE_URL, orgId, async (client) => {
    await setStripeCustomer(client, orgId, customerId);
    await recordCheckoutSession(client, { orgId, sessionId, planId, createdBy: userId });
  });
  return { customerId, sessionId };
}

describe("who may upgrade", () => {
  it("refuses an upgrade from a member who isn't an admin, and starts no checkout", async () => {
    const admin = await createAuthorizedUser(`billing-admin-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(admin.orgId, "free");
    const member = await createAuthorizedUserInOrg(`billing-member-${crypto.randomUUID()}@karachifoods.test`, {
      orgId: admin.orgId,
      role: "member",
    });

    const result = await callTool(member.accessToken, "upgrade_plan", { plan: "team" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("only a company admin");
    const sessions = await withTenantConnection(env.DATABASE_URL, admin.orgId, (client) =>
      client.query("SELECT 1 FROM checkout_sessions WHERE org_id = $1", [admin.orgId]),
    );
    expect(sessions.rows).toHaveLength(0);
    expect((await planOf(admin.orgId)).planId).toBe("free");
  });
});

describe("the Stripe webhook", () => {
  it("rejects an event that isn't signed with the endpoint's secret", async () => {
    const res = await sendStripeEvent(checkoutCompleted("cs_test_forged", "cus_test_forged"), "whsec_not_the_real_secret");
    expect(res.status).toBe(400);
  });

  it("changes only the company the session was recorded for, even when the metadata names another", async () => {
    const a = await createAuthorizedUser(`billing-a-${crypto.randomUUID()}@karachifoods.test`);
    const b = await createAuthorizedUser(`billing-b-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(a.orgId, "free");
    await setTestPlan(b.orgId, "free");
    const { customerId, sessionId } = await recordCheckout(a.orgId, a.userId, "pro");

    const res = await sendStripeEvent(checkoutCompleted(sessionId, customerId, { orgId: b.orgId }));

    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(true);
    expect((await planOf(a.orgId)).planId).toBe("pro");
    expect((await planOf(b.orgId)).planId).toBe("free");
  });

  it("ignores a session recorded for one company paired with another company's customer", async () => {
    const a = await createAuthorizedUser(`billing-mix-a-${crypto.randomUUID()}@karachifoods.test`);
    const b = await createAuthorizedUser(`billing-mix-b-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(a.orgId, "free");
    await setTestPlan(b.orgId, "free");
    const sessionForA = await recordCheckout(a.orgId, a.userId, "team");
    const customerOfB = await recordCheckout(b.orgId, b.userId, "pro");

    const res = await sendStripeEvent(checkoutCompleted(sessionForA.sessionId, customerOfB.customerId, { orgId: b.orgId }));

    expect(res.body.applied).toBe(false);
    expect((await planOf(a.orgId)).planId).toBe("free");
    expect((await planOf(b.orgId)).planId).toBe("free");
  });

  it("ignores a session this server never created, whatever its metadata says", async () => {
    const b = await createAuthorizedUser(`billing-unknown-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(b.orgId, "free");

    const res = await sendStripeEvent(checkoutCompleted(`cs_test_${crypto.randomUUID()}`, "cus_test_someone", { orgId: b.orgId }));

    expect(res.body.applied).toBe(false);
    expect((await planOf(b.orgId)).planId).toBe("free");
  });

  it("applies the same event once when Stripe delivers it twice", async () => {
    const a = await createAuthorizedUser(`billing-dup-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(a.orgId, "free");
    const { customerId, sessionId } = await recordCheckout(a.orgId, a.userId, "pro");
    const event = checkoutCompleted(sessionId, customerId);

    const first = await sendStripeEvent(event);
    const second = await sendStripeEvent(event);

    expect(first.body.applied).toBe(true);
    expect(second.status).toBe(200);
    expect(second.body.applied).toBe(false);
    const audit = await withTenantConnection(env.DATABASE_URL, a.orgId, (client) =>
      client.query("SELECT 1 FROM audit_log WHERE org_id = $1 AND tool_name = 'stripe:checkout.session.completed' AND result = 'ok'", [
        a.orgId,
      ]),
    );
    expect(audit.rows).toHaveLength(1);
    expect((await planOf(a.orgId)).planId).toBe("pro");
  });

  it("doesn't let an older event undo a newer one that arrived first", async () => {
    const a = await createAuthorizedUser(`billing-order-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(a.orgId, "free");
    const { customerId } = await recordCheckout(a.orgId, a.userId, "pro");
    const now = Math.floor(Date.now() / 1000);

    const newer = await sendStripeEvent(subscriptionUpdated(customerId, "stockroom_team_monthly", now));
    const older = await sendStripeEvent(subscriptionUpdated(customerId, "stockroom_pro_monthly", now - 60));

    expect(newer.body.applied).toBe(true);
    expect(older.body.applied).toBe(false);
    expect((await planOf(a.orgId)).planId).toBe("team");
  });

  it("copies the new plan into the company's usage object, so the next call is checked against it", async () => {
    const a = await createAuthorizedUser(`billing-copy-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(a.orgId, "free");
    // The first call stores a copy of Free in the usage object.
    expect((await callTool(a.accessToken, "get_my_plan")).structuredContent?.plan).toMatchObject({ planId: "free" });
    const { customerId, sessionId } = await recordCheckout(a.orgId, a.userId, "team");

    await sendStripeEvent(checkoutCompleted(sessionId, customerId));

    const status = await exports.CompanyUsage.getByName(`org:${a.orgId}`).status();
    expect(status.plan?.planId).toBe("team");
  });

  it("keeps a paying company's plan when another of its subscriptions is canceled", async () => {
    const a = await createAuthorizedUser(`billing-stray-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(a.orgId, "free");
    const { customerId, sessionId } = await recordCheckout(a.orgId, a.userId, "pro");
    const completed = checkoutCompleted(sessionId, customerId);
    const paidSubscription = completed.data.object.subscription as string;
    await sendStripeEvent(completed);

    // A second subscription for the same customer (a stray second checkout)
    // is canceled: the company still pays through the first one.
    const stray = await sendStripeEvent(subscriptionDeleted(customerId, `sub_test_stray_${crypto.randomUUID().slice(0, 8)}`));
    expect(stray.status).toBe(200);
    expect(stray.body.applied).toBe(false);
    expect(await planOf(a.orgId)).toMatchObject({ planId: "pro", status: "active" });

    // Canceling the subscription the plan comes from does move it to Free.
    const real = await sendStripeEvent(subscriptionDeleted(customerId, paidSubscription));
    expect(real.body.applied).toBe(true);
    expect(await planOf(a.orgId)).toMatchObject({ planId: "free", status: "canceled" });
  });
});

describe("a company that already pays", () => {
  it("gets no second checkout: it is sent to the billing portal instead", async () => {
    const admin = await createAuthorizedUser(`billing-twice-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(admin.orgId, "pro");

    // Refused before anything reaches Stripe, whichever plan is asked for.
    for (const planId of ["team", "pro"] as const) {
      const result = await startCheckout(env, { orgId: admin.orgId, userId: admin.userId, planId });
      expect(result).toMatchObject({ ok: false, alreadyPaying: true });
    }
    const sessions = await withTenantConnection(env.DATABASE_URL, admin.orgId, (client) =>
      client.query("SELECT 1 FROM checkout_sessions WHERE org_id = $1", [admin.orgId]),
    );
    expect(sessions.rows).toHaveLength(0);
  });
});

describe("the monthly limit", () => {
  it("lets exactly the calls that fit through when twenty arrive at once", async () => {
    const user = await createAuthorizedUser(`billing-race-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(user.orgId, "free");
    const free = await planOf(user.orgId);
    // Start 10 calls short of Free's monthly limit, without making 290 real
    // calls first.
    const usage = exports.CompanyUsage.getByName(`org:${user.orgId}`);
    await usage.setPlan(free);
    await usage.consume({ calls: free.limits.monthlyCalls - 10 });

    const results = await Promise.all(
      Array.from({ length: 20 }, () => callTool(user.accessToken, "list_my_companies")),
    );

    const refused = results.filter((r) => r.structuredContent?.limitReached === "calls");
    expect(refused).toHaveLength(10);
    expect(refused[0].content[0].text).toContain("/billing");
    expect((await usage.status()).usage.calls).toBe(free.limits.monthlyCalls);

    // At the limit, the company can still see its plan, free of charge.
    const plan = await callTool(user.accessToken, "get_my_plan");
    expect(plan.isError).toBeFalsy();
    expect((await usage.status()).usage.calls).toBe(free.limits.monthlyCalls);
  });

  it("asks before a report that uses a large share of the month, and charges only once confirmed", async () => {
    const user = await createAuthorizedUser(`billing-confirm-${crypto.randomUUID()}@karachifoods.test`);
    await setTestPlan(user.orgId, "free");

    const asked = await callTool(user.accessToken, "start_sales_report", { year: 2026 });

    expect(asked.isError).toBeFalsy();
    expect(asked.structuredContent?.requiredWord).toBe("CONFIRM");
    expect(asked.content[0].text).toContain("1 of your Free plan's 1 sales reports");
    const usage = exports.CompanyUsage.getByName(`org:${user.orgId}`);
    expect((await usage.status()).usage.reports).toBe(0);

    const confirmed = await callTool(user.accessToken, "start_sales_report", {
      year: 2026,
      confirm: "CONFIRM",
      confirmationToken: asked.structuredContent?.confirmationToken,
    });
    expect(confirmed.isError).toBeFalsy();
    expect(confirmed.structuredContent?.reportId).toBeTruthy();
    expect((await usage.status()).usage.reports).toBe(1);

    // The month's one report is used, so the next one is refused outright.
    const next = await callTool(user.accessToken, "start_sales_report", { year: 2025 });
    expect(next.structuredContent?.limitReached).toBe("reports");
  });
});

describe("a cancellation stops queued work", () => {
  async function cancelPlan(orgId: string): Promise<void> {
    // As the customer.subscription.deleted webhook leaves it, a moment
    // after the work below started.
    await withTenantConnection(env.DATABASE_URL, orgId, (client) =>
      client.query(
        `INSERT INTO company_plans (org_id, plan_id, status, last_event_at) VALUES ($1, 'free', 'canceled', now())
         ON CONFLICT (org_id) DO UPDATE SET plan_id = 'free', status = 'canceled', last_event_at = now()`,
        [orgId],
      ),
    );
  }

  it("refuses an import batch that was queued before the company canceled", async () => {
    const admin = await createAuthorizedUser(`billing-import-${crypto.randomUUID()}@karachifoods.test`);
    const importId = crypto.randomUUID();
    await withTenantConnection(env.DATABASE_URL, admin.orgId, (client) =>
      client.query("INSERT INTO imports (org_id, import_id, started_by_user_id, total_rows) VALUES ($1, $2, $3, 1)", [
        admin.orgId,
        importId,
        admin.userId,
      ]),
    );
    await cancelPlan(admin.orgId);

    const message: ImportBatchMessage = {
      envelope: { orgId: admin.orgId, userId: admin.userId, requestId: crypto.randomUUID() },
      importId,
      rows: [
        {
          rowNumber: 1,
          customerName: "Ali Traders",
          customerEmail: `row-${crypto.randomUUID()}@example.com`,
          customerCity: "Karachi",
          customerPhone: "+92-300-0000000",
          productName: "Desk Lamp",
          quantity: "1",
          unitPrice: "",
          orderDate: "",
        },
      ],
    };
    const batch = createMessageBatch("learn-mcp-step-20-staging-order-imports", [
      { id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body: message },
    ]);
    const ctx = createExecutionContext();
    await (worker.queue as unknown as (b: typeof batch, e: typeof env, c: typeof ctx) => Promise<void>)(batch, env, ctx);
    const result = await getQueueResult(batch, ctx);

    expect(result.retryMessages).toEqual([]);
    const status = await withTenantConnection(env.DATABASE_URL, admin.orgId, (client) =>
      getImportStatus(client, admin.orgId, admin.userId, importId),
    );
    expect(status?.status).toBe("refused");
    expect(status?.refusedReason).toContain("canceled its plan");
  });

  it("refuses to publish a report when the company canceled while it waited for approval", async () => {
    const admin = await createAuthorizedUser(`billing-report-${crypto.randomUUID()}@karachifoods.test`);

    const started = await callTool(admin.accessToken, "start_sales_report", { year: 2026 });
    const reportId = started.structuredContent?.reportId as string;
    expect(reportId).toBeTruthy();
    const deadline = Date.now() + 45000;
    let status = "";
    while (status !== "waiting_approval" && Date.now() < deadline) {
      status = (await callTool(admin.accessToken, "get_report_status", { reportId })).structuredContent?.status as string;
      if (status !== "waiting_approval") await new Promise((r) => setTimeout(r, 250));
    }
    expect(status).toBe("waiting_approval");

    await cancelPlan(admin.orgId);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, reportId);
    await instance.modify(async (m) => {
      await m.mockEvent({ type: "report-approval", payload: { approverUserId: admin.userId } });
    });

    let final: Record<string, unknown> | undefined;
    while (Date.now() < deadline + 15000) {
      final = (await callTool(admin.accessToken, "get_report_status", { reportId })).structuredContent;
      if (final?.status === "published" || final?.status === "refused") break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(final?.status).toBe("refused");
    expect(final?.refusedReason).toContain("canceled its plan");
  }, 90000);
});
