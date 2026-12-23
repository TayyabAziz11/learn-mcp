// Step 15: order.created / sales.threshold_reached (src/events.ts), the
// subscription tools (src/index.ts) backed by CompanyEvents
// (src/company-events.ts), and list_recent_events — the fallback for
// clients that don't speak the Events extension yet. This step's own
// submission checklist asks for two things above all: events and
// subscriptions never cross companies, and a duplicate delivery is
// ignored. Both are covered below, plus the "send it only once" threshold
// dedupe (this step's practice question 8) and the webhook URL safety
// check (practice question 6's design rule, enforced here rather than
// trusted to the platform).
import { env, SELF } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createAuthorizedUser, createAuthorizedUserInOrg, removeMembership } from "./test-auth-helpers";
import { withTenantConnection } from "./db";
import { isSafeWebhookUrl } from "./events";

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

/** Seeds one product and one customer, following user-state.test.ts's
 * seedProductAndCustomer, with a caller-chosen price so a test can control
 * exactly how much one order adds toward a monthly threshold. */
async function seedProductAndCustomer(orgId: string, price = "100.00"): Promise<{ productId: string; customerId: string }> {
  const productId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  await withTenantConnection(env.DATABASE_URL, orgId, async (client) => {
    const categoryId = crypto.randomUUID();
    await client.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)", [
      orgId,
      categoryId,
      "Events Test Category",
    ]);
    await client.query(
      "INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ($1, $2, $3, $4, $5)",
      [orgId, productId, categoryId, "Events Test Product", price],
    );
    await client.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city, phone) VALUES ($1, $2, $3, $4, $5, $6)",
      [orgId, customerId, "Events Test Customer", `${orgId}@events.test`, "Karachi", "+1-000-0000"],
    );
  });
  return { productId, customerId };
}

describe("order.created: emitted on create_order, with a small, actionable payload", () => {
  it("records order.created, visible through list_recent_events", async () => {
    const user = await createAuthorizedUser(`events-order-${crypto.randomUUID()}@karachifoods.test`);
    const { productId, customerId } = await seedProductAndCustomer(user.orgId);

    const created = await callTool(user.accessToken, "create_order", {
      customerId,
      lineItems: [{ productId, quantity: 2 }],
    });
    const orderId = created.result.structuredContent.orderId;

    const recent = await callTool(user.accessToken, "list_recent_events", {});
    const events = recent.result.structuredContent.events as Array<{
      eventId: string;
      type: string;
      payload: Record<string, unknown>;
    }>;
    const orderEvent = events.find((e) => e.type === "order.created" && e.payload.orderId === orderId);
    expect(orderEvent).toBeTruthy();
    // Small and actionable (this step's practice question 1): an id, a
    // total and a customer name — never the full customer record.
    expect(orderEvent!.payload).toEqual({
      orderId,
      total: "200.00",
      customerName: "Events Test Customer",
    });
    expect(Object.keys(orderEvent!.payload).sort()).toEqual(["customerName", "orderId", "total"]);
  });

  it("marks a retried createOrder call (same draftId) isNew: false, so index.ts never emits a second order.created for it", async () => {
    // index.ts's recordOrderEvents (the function that calls recordEvent
    // for order.created) short-circuits on `!order.isNew` — this is the
    // flag that guard reads, tested directly here at the source: a
    // retried submit_draft (this step's own retry path, src/orders.ts)
    // must land on the same order, not insert a second one, and
    // CreatedOrder.isNew is how the caller tells the two cases apart.
    const user = await createAuthorizedUser(`events-retry-${crypto.randomUUID()}@karachifoods.test`);
    const { productId, customerId } = await seedProductAndCustomer(user.orgId);
    const draftId = crypto.randomUUID();
    const { createOrder } = await import("./orders");

    await withTenantConnection(env.DATABASE_URL, user.orgId, async (client) => {
      const fresh = await createOrder(client, user.orgId, customerId, [{ productId, quantity: 1 }], draftId);
      expect(fresh.isNew).toBe(true);

      const retried = await createOrder(client, user.orgId, customerId, [{ productId, quantity: 1 }], draftId);
      expect(retried.isNew).toBe(false);
      expect(retried.orderId).toBe(fresh.orderId);
    });
  });
});

describe("sales.threshold_reached: fires once per month, not once per order", () => {
  it("fires exactly once even after two orders both cross the threshold", async () => {
    const user = await createAuthorizedUser(`events-threshold-${crypto.randomUUID()}@karachifoods.test`);
    const { productId, customerId } = await seedProductAndCustomer(user.orgId, "80.00");

    const settings = await callTool(user.accessToken, "update_company_settings", { salesThreshold: 100 });
    expect(settings.result.structuredContent.salesThreshold).toBe(100);

    // First order: 80, under the 100 threshold — no event yet.
    await callTool(user.accessToken, "create_order", { customerId, lineItems: [{ productId, quantity: 1 }] });
    const afterFirst = await callTool(user.accessToken, "list_recent_events", {});
    expect(
      (afterFirst.result.structuredContent.events as Array<{ type: string }>).filter(
        (e) => e.type === "sales.threshold_reached",
      ),
    ).toHaveLength(0);

    // Second order: running total 160, over the threshold — fires once.
    await callTool(user.accessToken, "create_order", { customerId, lineItems: [{ productId, quantity: 1 }] });
    // Third order: still over the threshold — must not fire again
    // (this step's practice question 8: managers getting dozens of
    // identical alerts is exactly the bug this dedupe prevents).
    await callTool(user.accessToken, "create_order", { customerId, lineItems: [{ productId, quantity: 1 }] });

    const afterThird = await callTool(user.accessToken, "list_recent_events", { limit: 50 });
    const thresholdEvents = (
      afterThird.result.structuredContent.events as Array<{ type: string; payload: Record<string, unknown> }>
    ).filter((e) => e.type === "sales.threshold_reached");
    expect(thresholdEvents).toHaveLength(1);
    expect(thresholdEvents[0].payload.threshold).toBe(100);
  });

  it("never fires when no threshold is configured (the default, 0)", async () => {
    const user = await createAuthorizedUser(`events-nothreshold-${crypto.randomUUID()}@karachifoods.test`);
    const { productId, customerId } = await seedProductAndCustomer(user.orgId, "999999.00");

    await callTool(user.accessToken, "create_order", { customerId, lineItems: [{ productId, quantity: 1 }] });
    const recent = await callTool(user.accessToken, "list_recent_events", {});
    expect(
      (recent.result.structuredContent.events as Array<{ type: string }>).filter(
        (e) => e.type === "sales.threshold_reached",
      ),
    ).toHaveLength(0);
  });
});

describe("tenant isolation: events and subscriptions never cross companies", () => {
  it("list_recent_events for company B never includes company A's events", async () => {
    const alice = await createAuthorizedUser(`events-alice-${crypto.randomUUID()}@karachifoods.test`);
    const bob = await createAuthorizedUser(`events-bob-${crypto.randomUUID()}@lahoretraders.test`);
    const { productId, customerId } = await seedProductAndCustomer(alice.orgId);

    await callTool(alice.accessToken, "create_order", { customerId, lineItems: [{ productId, quantity: 1 }] });

    const aliceEvents = await callTool(alice.accessToken, "list_recent_events", {});
    expect((aliceEvents.result.structuredContent.events as unknown[]).length).toBeGreaterThan(0);

    const bobEvents = await callTool(bob.accessToken, "list_recent_events", {});
    expect(bobEvents.result.structuredContent.events).toEqual([]);
  });

  it("subscribing in one company never affects another company's subscription", async () => {
    const alice = await createAuthorizedUser(`events-sub-alice-${crypto.randomUUID()}@karachifoods.test`);
    const bob = await createAuthorizedUser(`events-sub-bob-${crypto.randomUUID()}@lahoretraders.test`);

    const aliceSub = await callTool(alice.accessToken, "subscribe_to_events", {
      eventTypes: ["order.created"],
      webhookUrl: "https://alice.example.com/webhook",
    });
    expect(aliceSub.result.structuredContent.webhookUrl).toBe("https://alice.example.com/webhook");

    // Bob has never subscribed — unsubscribing in his own company must
    // report nothing to remove, never Alice's subscription in hers (the
    // CompanyEvents object is named "org:<orgId>", so a different orgId
    // always reaches a different object entirely — not merely a
    // different row inside a shared one).
    const bobUnsub = await callTool(bob.accessToken, "unsubscribe_from_events", {});
    expect(bobUnsub.result.structuredContent.removed).toBe(false);

    const aliceUnsub = await callTool(alice.accessToken, "unsubscribe_from_events", {});
    expect(aliceUnsub.result.structuredContent.removed).toBe(true);
  });
});

describe("subscribe_to_events: webhook URL safety", () => {
  it("refuses a non-https or private/local webhook URL", async () => {
    const user = await createAuthorizedUser(`events-unsafe-${crypto.randomUUID()}@karachifoods.test`);
    for (const unsafe of [
      "http://example.com/webhook",
      "https://localhost/webhook",
      "https://127.0.0.1/webhook",
      "https://10.0.0.5/webhook",
      "https://internal.local/webhook",
    ]) {
      const result = await callTool(user.accessToken, "subscribe_to_events", {
        eventTypes: ["order.created"],
        webhookUrl: unsafe,
      });
      expect(result.result.isError).toBe(true);
    }
  });

  it("accepts a public https URL, and a second subscribe replaces rather than duplicates it", async () => {
    const user = await createAuthorizedUser(`events-replace-${crypto.randomUUID()}@karachifoods.test`);
    const first = await callTool(user.accessToken, "subscribe_to_events", {
      eventTypes: ["order.created"],
      webhookUrl: "https://example.com/first",
    });
    const second = await callTool(user.accessToken, "subscribe_to_events", {
      eventTypes: ["order.created", "sales.threshold_reached"],
      webhookUrl: "https://example.com/second",
    });
    expect(second.result.structuredContent.subscriptionId).toBe(first.result.structuredContent.subscriptionId);
    expect(second.result.structuredContent.webhookUrl).toBe("https://example.com/second");
  });
});

describe("isSafeWebhookUrl: the same-depth check this step's README asks for", () => {
  it("accepts a public https URL", () => {
    expect(isSafeWebhookUrl("https://example.com/webhook")).toBe(true);
  });

  it("rejects http (not https)", () => {
    expect(isSafeWebhookUrl("http://example.com/webhook")).toBe(false);
  });

  it("rejects loopback, private-range and link-local literal addresses", () => {
    for (const unsafe of [
      "https://127.0.0.1/x",
      "https://10.1.2.3/x",
      "https://172.16.0.1/x",
      "https://192.168.1.1/x",
      "https://169.254.1.1/x",
      "https://0.0.0.0/x",
      "https://[::1]/x",
    ]) {
      expect(isSafeWebhookUrl(unsafe)).toBe(false);
    }
  });

  it("rejects localhost and obviously internal hostnames", () => {
    expect(isSafeWebhookUrl("https://localhost/x")).toBe(false);
    expect(isSafeWebhookUrl("https://service.internal/x")).toBe(false);
    expect(isSafeWebhookUrl("https://box.local/x")).toBe(false);
  });

  it("rejects an unparseable URL instead of throwing", () => {
    expect(isSafeWebhookUrl("not a url")).toBe(false);
  });
});

describe("delivery re-checks the subscriber's membership before each send", () => {
  it("stops sending to a subscriber removed from the company, and drops their subscription", async () => {
    const owner = await createAuthorizedUser(`events-owner-${crypto.randomUUID()}@karachifoods.test`);
    const staff = await createAuthorizedUserInOrg(`events-staff-${crypto.randomUUID()}@karachifoods.test`, {
      orgId: owner.orgId,
      role: "member",
    });
    const webhookUrl = `https://hooks.example.com/${crypto.randomUUID()}`;
    await callTool(staff.accessToken, "subscribe_to_events", { eventTypes: ["order.created"], webhookUrl });

    const { productId, customerId } = await seedProductAndCustomer(owner.orgId);
    await callTool(owner.accessToken, "create_order", { customerId, lineItems: [{ productId, quantity: 1 }] });
    const recent = await callTool(owner.accessToken, "list_recent_events", {});
    const orderEvent = (recent.result.structuredContent.events as Array<{ eventId: string; type: string }>).find(
      (e) => e.type === "order.created",
    )!;

    const { deliverEvent } = await import("./events");
    const { resolveTenantTier } = await import("./tenant-router");
    const { tier, databaseBindingName } = await resolveTenantTier(env, owner.orgId);
    const deliver = () =>
      deliverEvent(
        { env, orgId: owner.orgId, tier, databaseBindingName },
        { orgId: owner.orgId, userId: owner.userId, requestId: crypto.randomUUID() },
        orderEvent.eventId,
      );
    const sentTo = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.filter(([input]) => String(input instanceof Request ? input.url : input) === webhookUrl).length;

    // While the subscriber is a member, the event is sent to their webhook.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    try {
      await deliver();
      expect(sentTo(fetchSpy)).toBe(1);

      // Removed from the company: the same event is not sent again, and
      // the subscription is gone.
      await removeMembership(staff.userId, owner.orgId);
      await deliver();
      expect(sentTo(fetchSpy)).toBe(1);
    } finally {
      fetchSpy.mockRestore();
    }
    const { tenantCompanyObjectName } = await import("./tenant");
    const stub = exports.CompanyEvents.getByName(tenantCompanyObjectName({ orgId: owner.orgId }));
    expect(await stub.mySubscription(staff.userId)).toBeNull();
  });
});

describe("duplicate delivery: every event keeps one stable id across redelivery", () => {
  it("delivering the same event twice never changes its id or duplicates it in list_recent_events", async () => {
    const user = await createAuthorizedUser(`events-dup-${crypto.randomUUID()}@karachifoods.test`);
    const { productId, customerId } = await seedProductAndCustomer(user.orgId);

    await callTool(user.accessToken, "create_order", { customerId, lineItems: [{ productId, quantity: 1 }] });
    const first = await callTool(user.accessToken, "list_recent_events", {});
    const firstEvents = first.result.structuredContent.events as Array<{ eventId: string; type: string }>;
    const orderEvent = firstEvents.find((e) => e.type === "order.created")!;

    // The queue delivers at least once, so the consumer (src/index.ts's
    // processEventsQueueBatch, via deliverEvent in src/events.ts) may run
    // for the same eventId more than once. Call it directly a second
    // time, the same way a redelivered message would, and confirm the
    // event's own id — what a subscriber is expected to dedupe on (this
    // step's practice question 2) — never changes, and the outbox still
    // holds exactly one row for it.
    const { deliverEvent } = await import("./events");
    const { resolveTenantTier } = await import("./tenant-router");
    const { tier, databaseBindingName } = await resolveTenantTier(env, user.orgId);
    await deliverEvent({ env, orgId: user.orgId, tier, databaseBindingName }, { orgId: user.orgId, userId: user.userId, requestId: crypto.randomUUID() }, orderEvent.eventId);
    await deliverEvent({ env, orgId: user.orgId, tier, databaseBindingName }, { orgId: user.orgId, userId: user.userId, requestId: crypto.randomUUID() }, orderEvent.eventId);

    const after = await callTool(user.accessToken, "list_recent_events", { limit: 50 });
    const afterEvents = after.result.structuredContent.events as Array<{ eventId: string; type: string }>;
    const matching = afterEvents.filter((e) => e.eventId === orderEvent.eventId);
    expect(matching).toHaveLength(1);
  });
});
