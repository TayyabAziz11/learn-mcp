// One-off check for build prompt 8: does a policy/product search use a
// vector index at today's row counts, or a sequential scan? Run by hand
// (never in CI — it only prints EXPLAIN output and row counts, it doesn't
// assert anything):
//   npx tsx --env-file=.dev.vars scripts/explain-search.ts
import { Client } from "pg";
import { toVectorLiteral } from "../src/embeddings";

async function main() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows: counts } = await client.query<{ table: string; rows: string }>(
      `SELECT 'policy_passages' AS table, count(*)::text AS rows FROM policy_passages
       UNION ALL SELECT 'products', count(*)::text FROM products WHERE description_embedding IS NOT NULL`,
    );
    console.log("Row counts:");
    for (const row of counts) console.log(`  ${row.table}: ${row.rows}`);

    const probeVector = toVectorLiteral(new Array(1024).fill(0.01));
    console.log("\nEXPLAIN for the policy_passages search query (no org filter, worst case):");
    const { rows: plan } = await client.query(
      `EXPLAIN SELECT document_id, line, content, embedding <=> $1 AS distance
       FROM policy_passages ORDER BY embedding <=> $1 LIMIT 5`,
      [probeVector],
    );
    for (const row of plan) console.log(" ", Object.values(row)[0]);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
