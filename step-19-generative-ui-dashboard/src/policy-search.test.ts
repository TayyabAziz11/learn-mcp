// Tenant isolation and cite-or-abstain behavior for search_sales_policy
// and find_products. Uses the deterministic test embedder (same one the
// Worker itself selects via EMBEDDINGS_PROVIDER=test — see
// vitest.config.ts) so results are exact-match deterministic rather than
// semantically fuzzy: embedding the exact text of a seeded passage/
// description back as the "question" always lands at distance 0, and an
// unrelated question (not sharing exact text with anything seeded) lands
// far enough away to trigger abstention. This checks plumbing and
// row-level security, not search quality — evals/retrieval.json (build
// prompt 7) is what measures quality, against the real model.
import { exports } from "cloudflare:workers";
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser, createAuthorizedUserInOrg } from "./test-auth-helpers";
import { withTenantConnection } from "./db";
import { getEmbedder } from "./embeddings";
import { replacePolicyDocument } from "./policy-documents";
import { tenantObjectName } from "./tenant";

const testEmbedder = getEmbedder({ EMBEDDINGS_PROVIDER: "test" as "", AI: undefined as unknown as Ai });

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

async function cleanupCompany(orgId: string): Promise<void> {
  await withTenantConnection(env.DATABASE_URL, orgId, async (client) => {
    await client.query("DELETE FROM policy_passages WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM policy_documents WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM products WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
  });
}

describe("search_sales_policy: tenant isolation and cite-or-abstain", () => {
  it("never returns another company's passage, and abstains when nothing is close", async () => {
    const alice = await createAuthorizedUser(`policy-alice-${crypto.randomUUID()}@karachifoods.test`);
    const bob = await createAuthorizedUser(`policy-bob-${crypto.randomUUID()}@lahoretraders.test`);

    try {
      await withTenantConnection(env.DATABASE_URL, alice.orgId, (client) =>
        replacePolicyDocument(client, alice.orgId, "discounts.md", "Alice's unique discount rule text.", testEmbedder),
      );
      await withTenantConnection(env.DATABASE_URL, bob.orgId, (client) =>
        replacePolicyDocument(client, bob.orgId, "discounts.md", "Bob's unique discount rule text.", testEmbedder),
      );

      // Alice's own text comes back, cited, at distance 0.
      const own = await callTool(alice.accessToken, "search_sales_policy", {
        question: "Alice's unique discount rule text.",
      });
      expect(own.result.structuredContent.abstained).toBe(false);
      expect(own.result.structuredContent.matches[0].content).toBe("Alice's unique discount rule text.");
      expect(own.result.structuredContent.matches.map((m: { documentId: string }) => m.documentId)).not.toContain(
        undefined,
      );

      // Searching for Bob's exact text while authenticated as Alice never
      // surfaces it — either Alice's own unrelated passage comes back (far
      // from Bob's text) or nothing does, but never Bob's content.
      const crossTenant = await callTool(alice.accessToken, "search_sales_policy", {
        question: "Bob's unique discount rule text.",
      });
      const crossTenantContents = (crossTenant.result.structuredContent.matches as Array<{ content: string }>).map(
        (m) => m.content,
      );
      expect(crossTenantContents).not.toContain("Bob's unique discount rule text.");

      // A question sharing no text with anything either company seeded
      // abstains rather than citing an unrelated passage.
      const unrelated = await callTool(alice.accessToken, "search_sales_policy", {
        question: "completely unrelated question about something never loaded",
      });
      expect(unrelated.result.structuredContent.abstained).toBe(true);
      expect(unrelated.result.structuredContent.matches).toHaveLength(0);
    } finally {
      await cleanupCompany(alice.orgId);
      await cleanupCompany(bob.orgId);
    }
  }, 60000);
});

describe("find_products: tenant isolation and cite-or-abstain", () => {
  it("never returns another company's product, and abstains when nothing is close", async () => {
    const alice = await createAuthorizedUser(`findprod-alice-${crypto.randomUUID()}@karachifoods.test`);
    const bob = await createAuthorizedUser(`findprod-bob-${crypto.randomUUID()}@lahoretraders.test`);

    try {
      const aliceProductId = crypto.randomUUID();
      const bobProductId = crypto.randomUUID();
      await withTenantConnection(env.DATABASE_URL, alice.orgId, async (client) => {
        const categoryId = crypto.randomUUID();
        await client.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)", [
          alice.orgId,
          categoryId,
          "Findprod Category",
        ]);
        const [vector] = await testEmbedder.embed(["Alice's unique product description."]);
        await client.query(
          "INSERT INTO products (org_id, product_id, category_id, name, price, description, description_embedding) VALUES ($1, $2, $3, $4, $5, $6, $7)",
          [
            alice.orgId,
            aliceProductId,
            categoryId,
            "Alice Product",
            9.99,
            "Alice's unique product description.",
            `[${vector.join(",")}]`,
          ],
        );
      });
      await withTenantConnection(env.DATABASE_URL, bob.orgId, async (client) => {
        const categoryId = crypto.randomUUID();
        await client.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)", [
          bob.orgId,
          categoryId,
          "Findprod Category",
        ]);
        const [vector] = await testEmbedder.embed(["Bob's unique product description."]);
        await client.query(
          "INSERT INTO products (org_id, product_id, category_id, name, price, description, description_embedding) VALUES ($1, $2, $3, $4, $5, $6, $7)",
          [
            bob.orgId,
            bobProductId,
            categoryId,
            "Bob Product",
            9.99,
            "Bob's unique product description.",
            `[${vector.join(",")}]`,
          ],
        );
      });

      const own = await callTool(alice.accessToken, "find_products", {
        query: "Alice's unique product description.",
      });
      expect(own.result.structuredContent.abstained).toBe(false);
      expect(own.result.structuredContent.matches[0].productId).toBe(aliceProductId);

      const crossTenant = await callTool(alice.accessToken, "find_products", {
        query: "Bob's unique product description.",
      });
      const crossTenantIds = (crossTenant.result.structuredContent.matches as Array<{ productId: string }>).map(
        (m) => m.productId,
      );
      expect(crossTenantIds).not.toContain(bobProductId);

      const unrelated = await callTool(alice.accessToken, "find_products", {
        query: "completely unrelated query about something never loaded",
      });
      expect(unrelated.result.structuredContent.abstained).toBe(true);
    } finally {
      await cleanupCompany(alice.orgId);
      await cleanupCompany(bob.orgId);
    }
  }, 60000);
});

describe("search_sales_policy: its own rate limit (step 16, prompt 6)", () => {
  it("429s once the embedding budget is exhausted, naming the embedding-call limit, not the write limit's", async () => {
    const user = await createAuthorizedUser(`policy-rl-${crypto.randomUUID()}@karachifoods.test`);
    try {
      // The sliding-window algorithm itself (60/minute, independent of the
      // write limit's 20) is already proven at the Durable Object level in
      // user-state.test.ts — exhausting it with 60 real Neon + Workers AI
      // round trips through search_sales_policy here would only re-prove
      // the same arithmetic far more slowly and flakily. Exhaust the
      // budget directly on the caller's own object instead, and make only
      // the one real HTTP call that matters: does search_sales_policy
      // actually check it and return the embedding-limit's own 429?
      const stub = exports.UserState.getByName(tenantObjectName({ orgId: user.orgId, userId: user.userId }));
      for (let i = 0; i < 60; i++) {
        expect((await stub.checkEmbeddingRateLimit()).allowed).toBe(true);
      }

      const over = await callTool(user.accessToken, "search_sales_policy", { question: "one too many" });
      expect(over.result.isError).toBe(true);
      expect(over.result.content[0].text).toContain("429");
      expect(over.result.content[0].text).toContain("search calls per user per minute");
    } finally {
      await cleanupCompany(user.orgId);
    }
  });
});

describe("add_policy_document: admin-only", () => {
  it("refuses a non-admin caller", async () => {
    const admin = await createAuthorizedUser(`policy-admin-${crypto.randomUUID()}@karachifoods.test`);
    const member = await createAuthorizedUserInOrg(`policy-member-${crypto.randomUUID()}@karachifoods.test`, {
      orgId: admin.orgId,
      role: "member",
    });
    try {
      const res = await callTool(member.accessToken, "add_policy_document", {
        documentId: "discounts.md",
        text: "1. Some rule.",
      });
      expect(res.result.isError).toBe(true);
      expect(res.result.content[0].text).toContain("403");
    } finally {
      await cleanupCompany(admin.orgId);
    }
  });
});
