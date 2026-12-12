// Turns text into vectors for pgvector search (book lesson 19.13, field
// guide F4). Every passage and every question must be embedded with the
// same model — comparing vectors from two different models is meaningless,
// even if both happen to produce the same number of dimensions (practice
// question 1 in this step's README).
export const EMBEDDING_DIMENSIONS = 1024;
const MODEL = "@cf/baai/bge-m3";

export interface Embedder {
  /** Embeds a batch of texts, in order. Throws if any resulting vector
   * doesn't have exactly EMBEDDING_DIMENSIONS numbers — a silent
   * dimension mismatch would otherwise surface much later as a confusing
   * Postgres insert error instead of here, at the source. */
  embed(texts: string[]): Promise<number[][]>;
}

function assertDimensions(vectors: number[][]): void {
  for (const [i, v] of vectors.entries()) {
    if (v.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding ${i} has ${v.length} dimensions, expected ${EMBEDDING_DIMENSIONS} (model: ${MODEL}). ` +
          "Every vector column in this server is vector(1024) to match this model exactly.",
      );
    }
  }
}

/** The real embedder, calling Workers AI's bge-m3 model through the AI
 * binding. Used in dev and production; never in tests (see
 * getEmbedder below). */
function realEmbedder(ai: Ai): Embedder {
  return {
    async embed(texts) {
      if (texts.length === 0) return [];
      const result = await ai.run(MODEL, { text: texts });
      const vectors = (result as { data: number[][] }).data;
      assertDimensions(vectors);
      return vectors;
    },
  };
}

/** A deterministic, offline stand-in for bge-m3: same text in, same
 * 1,024-number vector out, every time, with no network call. This is NOT
 * semantically meaningful (it doesn't group similar meanings together),
 * so it's only for tests that check plumbing (dimensions, storage,
 * row-level security, "my search never returns another company's
 * passage") rather than tests that check *which* passage comes back —
 * evals/retrieval.json always runs against the real model instead. */
function testEmbedder(): Embedder {
  return {
    async embed(texts) {
      return texts.map((text) => {
        // A simple string hash, expanded to 1,024 numbers in [-1, 1] by
        // walking the hash forward — enough to make different texts
        // produce different vectors without pulling in a real embedding
        // model or any dependency.
        let h = 2166136261;
        for (let i = 0; i < text.length; i++) {
          h = (h ^ text.charCodeAt(i)) * 16777619;
          h >>>= 0;
        }
        const vector = new Array<number>(EMBEDDING_DIMENSIONS);
        let state = h || 1;
        for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
          state = (state * 1103515245 + 12345) >>> 0;
          vector[i] = (state / 0xffffffff) * 2 - 1;
        }
        return vector;
      });
    },
  };
}

/** Picks the real or test embedder from the Worker's own env — never from
 * a tool argument, since which embedder runs is a deployment choice, not
 * something a caller should be able to influence. */
export function getEmbedder(env: Pick<Env, "AI" | "EMBEDDINGS_PROVIDER">): Embedder {
  // cloudflare.config.ts binds the literal "" (overridden to "test" only by
  // vitest.config.ts's miniflare bindings), so the generated type is the
  // narrow "" — widen it before comparing.
  if ((env.EMBEDDINGS_PROVIDER as string) === "test") {
    return testEmbedder();
  }
  // cloudflare.config.ts leaves the AI binding out only while Vitest runs,
  // where the test embedder above is always chosen.
  if (!env.AI) {
    throw new Error("The Workers AI binding (AI) is missing from this environment.");
  }
  return realEmbedder(env.AI);
}

/** Formats a JS number array as the literal pgvector expects in a
 * parameterized query, e.g. "[0.12,-0.98,...]". pg sends this as a plain
 * string parameter; Postgres's vector type parses it on the way in. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
