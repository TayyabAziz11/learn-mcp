// Cite-or-abstain search over pgvector: both tools return either a short
// list of passages/products the model can quote (each with where it came
// from) or an explicit "nothing found" — never a best-effort guess dressed
// up as an answer (book lesson 19.13, field guide F4). The threshold below
// is a starting point, not a tuned constant; evals/retrieval.json (build
// prompt 7) is what actually measures whether it's set well.
import type { Client } from "pg";
import type { PassageEmbedder } from "./policy-documents";
import { toVectorLiteral } from "./embeddings";

/** Cosine distance (pgvector's `<=>`) ranges 0 (identical) to 2
 * (opposite). Above this, a result is treated as unrelated rather than a
 * weak match — the tool abstains instead of citing it.
 *
 * Measured against the real @cf/baai/bge-m3 model (live in Claude.ai,
 * learn-mcp-step-08, 2026-12-08) on a 3-line discounts.md: on-topic
 * questions matched at 0.284-0.431, off-topic questions (free shipping,
 * store hours) matched no closer than 0.486 — a ~0.15 gap, with 0.45
 * sitting in the middle. The untested 0.6 placeholder this replaces let an
 * off-topic question through uncited. This is still only one small
 * document and four probe questions; re-check the cutoff once real policy
 * documents and a broader question set exist (evals/retrieval.json). */
const ABSTAIN_DISTANCE_THRESHOLD = 0.45;
const MAX_RESULTS = 5;

export interface PolicyMatch {
  documentId: string;
  line: number;
  content: string;
  distance: number;
}

export interface PolicySearchResult {
  abstained: boolean;
  matches: PolicyMatch[];
}

export async function searchSalesPolicy(
  client: Client,
  orgId: string,
  question: string,
  embedder: PassageEmbedder,
): Promise<PolicySearchResult> {
  const [vector] = await embedder.embed([question]);
  const { rows } = await client.query<{ document_id: string; line: number; content: string; distance: number }>(
    `SELECT document_id, line, content, embedding <=> $1 AS distance
     FROM policy_passages
     WHERE org_id = $2
     ORDER BY embedding <=> $1
     LIMIT $3`,
    [toVectorLiteral(vector), orgId, MAX_RESULTS],
  );
  const matches = rows
    .filter((r) => r.distance <= ABSTAIN_DISTANCE_THRESHOLD)
    .map((r) => ({ documentId: r.document_id, line: r.line, content: r.content, distance: r.distance }));
  return { abstained: matches.length === 0, matches };
}

export interface ProductMatch {
  productId: string;
  name: string;
  description: string;
  distance: number;
}

export interface ProductSearchResult {
  abstained: boolean;
  matches: ProductMatch[];
}

export async function findProducts(
  client: Client,
  orgId: string,
  query: string,
  embedder: PassageEmbedder,
): Promise<ProductSearchResult> {
  const [vector] = await embedder.embed([query]);
  const { rows } = await client.query<{
    product_id: string;
    name: string;
    description: string;
    distance: number;
  }>(
    `SELECT product_id, name, description, description_embedding <=> $1 AS distance
     FROM products
     WHERE org_id = $2 AND description_embedding IS NOT NULL
     ORDER BY description_embedding <=> $1
     LIMIT $3`,
    [toVectorLiteral(vector), orgId, MAX_RESULTS],
  );
  const matches = rows
    .filter((r) => r.distance <= ABSTAIN_DISTANCE_THRESHOLD)
    .map((r) => ({ productId: r.product_id, name: r.name, description: r.description, distance: r.distance }));
  return { abstained: matches.length === 0, matches };
}
