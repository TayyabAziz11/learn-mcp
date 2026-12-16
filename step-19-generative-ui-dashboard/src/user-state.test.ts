// Step 11, prompts 3-7: the UserState Durable Object (src/user-state.ts) —
// draft orders built over several tool calls, an exact per-user rate
// limit, and the tenant isolation that makes both safe to trust.
import { exports } from "cloudflare:workers";
import { env, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser } from "./test-auth-helpers";
import { withTenantConnection } from "./db";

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

/** Inserts just enough rows (one product, one customer) for a draft order
 * to validate against, following src/index.test.ts's seedSalesData. */
async function seedProductAndCustomer(orgId: string): Promise<{ productId: string; customerId: string }> {
  const productId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  await withTenantConnection(env.DATABASE_URL, orgId, async (client) => {
    const categoryId = crypto.randomUUID();
    await client.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)", [
      orgId,
      categoryId,
      "Test Category",
    ]);
    await client.query(
      "INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ($1, $2, $3, $4, $5)",
      [orgId, productId, categoryId, "Test Product", "9.99"],
    );
    await client.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city, phone) VALUES ($1, $2, $3, $4, $5, $6)",
      [orgId, customerId, "Test Customer", `${orgId}@test.example`, "Karachi", "+1-000-0000"],
    );
  });
  return { productId, customerId };
}

describe("draft order tools: add_to_draft, view_draft, clear_draft, submit_draft", () => {
  it("builds a draft over several calls, then submits it as a real order", async () => {
    const user = await createAuthorizedUser(`draft-${crypto.randomUUID()}@karachifoods.test`);
    const { productId, customerId } = await seedProductAndCustomer(user.orgId);

    const empty = await callTool(user.accessToken, "view_draft", {});
    expect(empty.result.structuredContent.draft).toBeNull();

    const first = await callTool(user.accessToken, "add_to_draft", { customerId, productId, quantity: 2 });
    expect(first.result.structuredContent.lineItems).toEqual([{ productId, quantity: 2 }]);
    expect(first.result.structuredContent.customerId).toBe(customerId);

    // A second call for the same product adds to the existing line
    // instead of creating a duplicate one.
    const second = await callTool(user.accessToken, "add_to_draft", { productId, quantity: 3 });
    expect(second.result.structuredContent.lineItems).toEqual([{ productId, quantity: 5 }]);

    const viewed = await callTool(user.accessToken, "view_draft", {});
    expect(viewed.result.structuredContent.draft.lineItems).toEqual([{ productId, quantity: 5 }]);

    const submitted = await callTool(user.accessToken, "submit_draft", {});
    expect(submitted.result.isError).toBeFalsy();
    expect(submitted.result.structuredContent.total).toBe("49.95");

    // The draft is gone once the order is placed.
    const afterSubmit = await callTool(user.accessToken, "view_draft", {});
    expect(afterSubmit.result.structuredContent.draft).toBeNull();
  });

  it("refuses to submit an empty draft, and a draft with no customer set", async () => {
    const user = await createAuthorizedUser(`draft-empty-${crypto.randomUUID()}@karachifoods.test`);
    const { productId } = await seedProductAndCustomer(user.orgId);

    const emptySubmit = await callTool(user.accessToken, "submit_draft", {});
    expect(emptySubmit.result.isError).toBe(true);
    expect(emptySubmit.result.content[0].text).toContain("no draft order");

    await callTool(user.accessToken, "add_to_draft", { productId, quantity: 1 });
    const noCustomer = await callTool(user.accessToken, "submit_draft", {});
    expect(noCustomer.result.isError).toBe(true);
    expect(noCustomer.result.content[0].text).toContain("no customer set");
  });

  it("clear_draft discards an in-progress draft without submitting it", async () => {
    const user = await createAuthorizedUser(`draft-clear-${crypto.randomUUID()}@karachifoods.test`);
    const { productId, customerId } = await seedProductAndCustomer(user.orgId);

    await callTool(user.accessToken, "add_to_draft", { customerId, productId, quantity: 1 });

    // clear_draft is destructive (SECURITY.md risk #3) and asks for
    // confirmation before it actually clears anything — the first call
    // only returns a sealed confirmationToken, with structuredContent
    // reporting cleared: false, exactly as it would for any other asked-
    // but-not-yet-confirmed call.
    const asked = await callTool(user.accessToken, "clear_draft", {});
    expect(asked.result.structuredContent.cleared).toBe(false);
    const token = asked.result.content[0].text.match(/confirmationToken: "([^"]+)"/)?.[1];
    expect(token).toBeDefined();

    const cleared = await callTool(user.accessToken, "clear_draft", { confirm: "CLEAR", confirmationToken: token });
    expect(cleared.result.structuredContent.cleared).toBe(true);

    const afterClear = await callTool(user.accessToken, "view_draft", {});
    expect(afterClear.result.structuredContent.draft).toBeNull();
  });
});

describe("tenant isolation: the object is named from the verified caller, never from input", () => {
  it("two different companies, same tenantObjectName suffix shape, never share a draft", async () => {
    // tenantObjectName builds "org:<orgId>:user:<userId>" (src/tenant.ts).
    // Real signed-up users always get distinct, random userIds, so this
    // test reaches the Durable Object binding directly with two names that
    // share the same userId segment but differ only in orgId — exactly
    // the risk this step's practice question 2 describes (a model that
    // could pass another company's id) — and confirms they are two
    // completely separate objects regardless.
    const sharedUserId = `user-${crypto.randomUUID()}`;
    const nameA = `org:company-a:user:${sharedUserId}`;
    const nameB = `org:company-b:user:${sharedUserId}`;

    const stubA = exports.UserState.getByName(nameA);
    const stubB = exports.UserState.getByName(nameB);

    await stubA.addToDraft("customer-a", { productId: "product-a", quantity: 1 });

    const draftA = await stubA.viewDraft();
    const draftB = await stubB.viewDraft();
    expect(draftA?.lineItems).toEqual([{ productId: "product-a", quantity: 1 }]);
    expect(draftB).toBeNull();
  });

  it("a rate limit set in one user's object never affects another user's", async () => {
    const stubA = exports.UserState.getByName(`org:rl-a:user:${crypto.randomUUID()}`);
    const stubB = exports.UserState.getByName(`org:rl-b:user:${crypto.randomUUID()}`);

    for (let i = 0; i < 20; i++) {
      const result = await stubA.checkRateLimit();
      expect(result.allowed).toBe(true);
    }
    const exhausted = await stubA.checkRateLimit();
    expect(exhausted.allowed).toBe(false);

    // A different user's object starts with a fresh window.
    const fresh = await stubB.checkRateLimit();
    expect(fresh.allowed).toBe(true);
  });
});

describe("rate limit: exact under truly simultaneous calls", () => {
  it("lets exactly 20 of 25 concurrent calls through, never more", async () => {
    const stub = exports.UserState.getByName(`org:concurrent:user:${crypto.randomUUID()}`);
    // Promise.all fires all 25 calls before any of them resolves — this is
    // the "truly simultaneous" case the README's prompt 7 and this step's
    // practice question 1 ask for, as opposed to 25 calls awaited one at a
    // time (which an eventually-consistent store like Workers KV could
    // also get right by accident). A Durable Object handles the requests
    // it receives one at a time (practice question 8), so even fired
    // together they're each applied to the same in-memory/storage state in
    // turn, never two reading the same stale count.
    const results = await Promise.all(Array.from({ length: 25 }, () => stub.checkRateLimit()));
    const allowedCount = results.filter((r) => r.allowed).length;
    expect(allowedCount).toBe(20);
  });
});

describe("embedding rate limit: its own budget, separate from the write limit (step 16, prompt 6)", () => {
  it("exhausting the write limit leaves the embedding budget untouched, and vice versa", async () => {
    const stub = exports.UserState.getByName(`org:embed-rl:user:${crypto.randomUUID()}`);

    for (let i = 0; i < 20; i++) {
      expect((await stub.checkRateLimit()).allowed).toBe(true);
    }
    expect((await stub.checkRateLimit()).allowed).toBe(false);

    // The write budget is exhausted, but search_sales_policy/find_products
    // never call checkRateLimit — only checkEmbeddingRateLimit, which has
    // its own storage key (embeddingCallTimestamps) and is still fresh.
    expect((await stub.checkEmbeddingRateLimit()).allowed).toBe(true);
  });

  it("the embedding limit is looser (60/minute) and exhausts on its own schedule", async () => {
    const stub = exports.UserState.getByName(`org:embed-rl-2:user:${crypto.randomUUID()}`);

    for (let i = 0; i < 60; i++) {
      const result = await stub.checkEmbeddingRateLimit();
      expect(result.allowed).toBe(true);
      expect(result.limit).toBe(60);
    }
    const exhausted = await stub.checkEmbeddingRateLimit();
    expect(exhausted.allowed).toBe(false);
    expect(exhausted.retryAfterSeconds).toBeGreaterThan(0);

    // Exhausting it doesn't touch the write limit's own 20/minute budget.
    expect((await stub.checkRateLimit()).allowed).toBe(true);
  });
});

describe("alarm: a stale draft is cleared", () => {
  it("clears the draft when the alarm fires, as if a day had passed untouched", async () => {
    const stub = exports.UserState.getByName(`org:alarm-test:user:${crypto.randomUUID()}`);
    await stub.addToDraft("some-customer", { productId: "some-product", quantity: 1 });
    expect(await stub.viewDraft()).not.toBeNull();

    // runDurableObjectAlarm (from @cloudflare/vitest-plugin) triggers a
    // scheduled alarm immediately in tests, instead of waiting 24 real
    // hours for it to fire.
    await runDurableObjectAlarm(stub);

    expect(await stub.viewDraft()).toBeNull();
  });
});
