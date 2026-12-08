// Loads one of the two canned sales-policy sets (scripts/sample-policies.ts)
// for a real company, and embeds every product description that company
// has — both through the real @cf/baai/bge-m3 model.
//
// This script runs on your own machine with plain Node (not inside the
// Worker), so it can't use the "AI" binding src/embeddings.ts calls in
// production — it calls Workers AI's REST API directly instead, with its
// own API token. Keep that token out of .dev.vars's committed example file
// and name it WORKERS_AI_API_TOKEN, not CLOUDFLARE_API_TOKEN, so it's never
// confused with (or silently picked up as) Wrangler's own deploy/login
// credentials.
//
// Usage:
//   npx tsx --env-file=.dev.vars scripts/embed.ts <orgId> <a|b>
//
// Requires in .dev.vars (see .dev.vars.example):
//   CLOUDFLARE_ACCOUNT_ID=...
//   WORKERS_AI_API_TOKEN=...   (Workers AI:Read + Workers AI:Edit scope)
import { Client } from "pg";
import { EMBEDDING_DIMENSIONS, toVectorLiteral } from "../src/embeddings";
import { replacePolicyDocument, type PassageEmbedder } from "../src/policy-documents";
import { POLICY_SETS } from "./sample-policies";

const MODEL = "@cf/baai/bge-m3";

function restEmbedder(accountId: string, token: string): PassageEmbedder {
  return {
    async embed(texts: string[]) {
      if (texts.length === 0) return [];
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ text: texts }),
        },
      );
      if (!res.ok) {
        throw new Error(`Workers AI request failed: ${res.status} ${await res.text()}`);
      }
      const body = (await res.json()) as { result: { data: number[][] }; success: boolean; errors?: unknown[] };
      if (!body.success) {
        throw new Error(`Workers AI returned an error: ${JSON.stringify(body.errors)}`);
      }
      const vectors = body.result.data;
      for (const [i, v] of vectors.entries()) {
        if (v.length !== EMBEDDING_DIMENSIONS) {
          throw new Error(`Embedding ${i} has ${v.length} dimensions, expected ${EMBEDDING_DIMENSIONS}.`);
        }
      }
      return vectors;
    },
  };
}

async function main() {
  const [orgId, companyKey] = process.argv.slice(2);
  if (!orgId || (companyKey !== "a" && companyKey !== "b")) {
    throw new Error("Usage: embed.ts <orgId> <a|b>");
  }
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!accountId || !token) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN must be set (see .dev.vars.example).");
  }
  const embedder = restEmbedder(accountId, token);
  const policySet = POLICY_SETS[companyKey];

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  client.on("error", (err) => console.error("Postgres client error:", err));
  await client.connect();

  try {
    await client.query("BEGIN");
    // A standalone, un-transacted set_config('...', true) reverts before
    // the next statement runs (each un-transacted statement is its own
    // implicit, auto-committed transaction) — this script wraps every
    // write in one explicit BEGIN...COMMIT, so the session-scoped setting
    // here lasts for the whole run.
    await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);

    for (const [documentId, text] of Object.entries(policySet)) {
      const { passageCount } = await replacePolicyDocument(client, orgId, documentId, text, embedder);
      console.log(`Loaded ${documentId}: ${passageCount} passages.`);
    }

    const products = await client.query<{ product_id: string; description: string | null }>(
      "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
      [orgId],
    );
    if (products.rows.length > 0) {
      const vectors = await embedder.embed(products.rows.map((p) => p.description!));
      for (const [i, product] of products.rows.entries()) {
        await client.query(
          "UPDATE products SET description_embedding = $1 WHERE org_id = $2 AND product_id = $3",
          [toVectorLiteral(vectors[i]), orgId, product.product_id],
        );
      }
      console.log(`Embedded ${products.rows.length} product description(s).`);
    }

    await client.query("COMMIT");
    console.log(`Embedded policy set "${companyKey}" and product descriptions for company ${orgId}.`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
