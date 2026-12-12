// Splitting a policy document into passages, and replacing a document's
// passages in one transaction — shared by the add_policy_document tool
// (src/index.ts) and the one-off scripts/embed.ts loader, so a document
// loaded either way is split and stored exactly the same way.
import type { Client } from "pg";
import { EMBEDDING_DIMENSIONS, toVectorLiteral } from "./embeddings";

export interface Passage {
  line: number;
  content: string;
}

/** One passage per non-blank line (book lesson 19.13: one passage per
 * rule). Line numbers are 1-based and count every line of the source text,
 * including blank ones, so a citation's line number always matches what a
 * person sees if they open the same document in an editor. */
export function splitIntoPassages(text: string): Passage[] {
  return text
    .split("\n")
    .map((line, i) => ({ line: i + 1, content: line.trim() }))
    .filter((p) => p.content.length > 0 && !p.content.startsWith("#")); // skip blank lines and markdown headings
}

export interface PassageEmbedder {
  embed(texts: string[]): Promise<number[][]>;
}

const MAX_DOCUMENT_CHARS = 20_000;

/** Replaces one document's passages for one company, in the caller's
 * already-open tenant transaction: deletes every passage this document
 * previously had, embeds the new text's passages in one batch, and
 * inserts them. The policy_documents row's upsert and the passage
 * replace happen in the same transaction as every other write this
 * server makes, so a crash partway through never leaves a document with
 * only some of its passages replaced. */
export async function replacePolicyDocument(
  client: Client,
  orgId: string,
  documentId: string,
  text: string,
  embedder: PassageEmbedder,
): Promise<{ passageCount: number }> {
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new Error(
      `Document is ${text.length} characters, over the ${MAX_DOCUMENT_CHARS}-character limit for one policy document.`,
    );
  }
  const passages = splitIntoPassages(text);
  if (passages.length === 0) {
    throw new Error("Document has no non-blank, non-heading lines to store as passages.");
  }

  await client.query(
    `INSERT INTO policy_documents (org_id, document_id, loaded_at) VALUES ($1, $2, now())
     ON CONFLICT (org_id, document_id) DO UPDATE SET loaded_at = now()`,
    [orgId, documentId],
  );
  // ON DELETE CASCADE from policy_passages' foreign key would also work,
  // but a deleting UPSERT above never deletes the parent row, so passages
  // need their own explicit delete before the new ones are inserted.
  await client.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);

  const vectors = await embedder.embed(passages.map((p) => p.content));
  for (const [i, passage] of passages.entries()) {
    const vector = vectors[i];
    if (!vector || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Embedding ${i} for ${documentId} has the wrong number of dimensions.`);
    }
    await client.query(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5)",
      [orgId, documentId, passage.line, passage.content, toVectorLiteral(vector)],
    );
  }
  return { passageCount: passages.length };
}
