# Step 08: Semantic Search (pgvector) — Notes

**Live `/mcp` URL:** https://learn-mcp-step-08.tayyablaptop019.workers.dev/mcp

## What this server does

Builds on step 07's multi-tenant sales server and adds **search by meaning** on top of the existing RLS-protected Neon database: a sales policy question answered by citing the exact rule (document + line), or an explicit abstention when nothing in the company's policies covers it, plus a product search that finds products by what they do rather than by name. `@cf/baai/bge-m3` on Workers AI (1,024-dimension vectors) embeds both the stored passages/descriptions and every incoming question; pgvector's `<=>` cosine-distance operator does the nearest-neighbor search, filtered through the same `current_setting('app.tenant_id', true)` row-level security every other business table already uses — one company's passages are never visible to another's search, even when both companies store the identical sentence.

## New tools

- `search_sales_policy` (read-only) — embeds the question, returns the nearest policy passages for the caller's own company, each with `documentId`, `line`, `content` and `distance`. Below `ABSTAIN_DISTANCE_THRESHOLD` (`src/policy-search.ts`), returns `abstained: true` and no passages rather than a best-effort guess (book lesson 19.13/19.15's cite-or-abstain pattern).
- `find_products` (read-only) — same shape, searching `products.description_embedding` instead.
- `add_policy_document` (admin-only, destructive) — splits a document into one passage per non-blank, non-heading line, embeds every passage through the real `AI` binding, and replaces the previous version of that `document_id` for the caller's company in one transaction (`src/policy-documents.ts`). Refuses members with a clear error; refuses documents over 20,000 characters.

## Data model (`db/migrations/0009_pgvector_policies.sql`, `0010_hnsw_index.sql`)

`policy_documents` (one row per loaded document version) and `policy_passages` (one row per rule, `vector(1024)` embedding nullable only between insert and embed completing) — both under the same `FORCE ROW LEVEL SECURITY` + `tenant_isolation` policy as every other business table, with `TRUNCATE` revoked from `app_user` exactly as step 06 established. `products` gained `description` and `description_embedding` columns, nullable, so a product with no description simply can't be found by `find_products`.

## Embeddings (`src/embeddings.ts`)

`getEmbedder(env)` returns one of two interchangeable `PassageEmbedder`s:
- the real one, calling `env.AI.run("@cf/baai/bge-m3", {...})` — used by the deployed Worker and by `add_policy_document`;
- `testEmbedder`, a deterministic non-semantic hash of each exact string into a 1,024-number vector, used by every test and by CI. It's exact-match-only: it does **not** group paraphrases together, so it can verify plumbing (a query, a threshold, a schema) but not retrieval quality — see "Retrieval eval" below for what each mode actually proves.

Workers AI's `AI` binding has **no local simulator at all** (confirmed from `@cloudflare/vitest-plugin`'s own source: it's categorized as "this resource will never have a local simulator," and `remote: true` would mean Miniflare tries a real Cloudflare connection — which hangs indefinitely without real auth, not viable for offline tests/CI). So tests run against a generated copy of `wrangler.jsonc` with the `ai` key stripped (`vitest.config.ts`'s `writeTestWranglerConfig`) — safe only because `EMBEDDINGS_PROVIDER=test` means `env.AI` is never actually read by any test.

## Loading real data (`npm run embed`)

`scripts/embed.ts` loads one of two canned policy sets (`scripts/sample-policies.ts`, companies "a"/"b", each with different discount/return/credit-terms numbers so cross-tenant tests have something real to distinguish) into a company, and embeds every product description that company has — using Cloudflare's **REST API** directly (`POST .../ai/run/@cf/baai/bge-m3` with a bearer token), not the `AI` binding, because a plain Node script run from a developer's machine isn't the deployed Worker and has no binding to call. Needs `CLOUDFLARE_ACCOUNT_ID` and `WORKERS_AI_API_TOKEN` in `.dev.vars` (see `.dev.vars.example` for where to get them).

**Credentials now set and run (2026-12-08).** The API token was created from the Cloudflare dashboard (My Profile → API Tokens → the "Workers AI" template, giving exactly Workers AI: Read + Workers AI: Edit, no broader scope). One wrinkle worth recording: the account ID `wrangler whoami` reports (the account the deployed Worker and the step-08 D1/Hyperdrive bindings actually live under) turned out to be a **different** Cloudflare account than the one signed into the browser session that created the token — the first attempt failed with a 401 "Authentication error" from the `ai/run` endpoint until the account ID in `.dev.vars` was corrected to match the token's own account (confirmed via the dashboard's own account-switcher URL, `https://dash.cloudflare.com/<accountId>`, which 404s for an account the signed-in session doesn't belong to). Workers AI itself doesn't care which account runs it — the embeddings it returns are identical either way — so this only matters for getting the token/account-ID pair to actually authenticate, not for data correctness.

`npm run embed C7lKEnfXjoVJ2fLzocGy2Vdkx2Cqnkrb a` loaded policy set "a" (discounts.md, returns.md, credit-terms.md — 5 passages each) into the real test company used for cross-client testing above, replacing its earlier 3-line `discounts.md` test document with a fuller, more realistic set to try live.

## Retrieval eval (`evals/retrieval.json`, `scripts/eval-retrieval.ts`, `npm run eval:retrieval`)

Twelve fixed questions (six per sample company: five the policies answer, one that's off-topic and must abstain), each with the expected `{documentId, line}` or `"abstain"`. The script seeds its own throwaway companies, loads the sample policies, runs every question through `search_sales_policy`, and reports **found-in-top-3** and **abstention-correct** percentages against a recorded baseline per embedder mode — failing the build if either drops.

The two baselines mean different things and are not comparable to each other:
- **`test` baseline (`{ foundInTop3: 0, abstention: 2/12 }`)** — measured, not aspirational. The test embedder is a non-semantic hash, so a paraphrased question landing near its expected passage is chance; this baseline exists only to catch a **plumbing** regression (a broken query, a passage that silently failed to load, a schema or threshold change) via a shift in these deterministic numbers. This is what CI runs.
- **`real` baseline — measured 2026-12-08: `{ foundInTop3: 10/12, abstention: 1 }`.** Running `npm run eval:retrieval -- --real` against the actual bge-m3 model first reported "Found in top 3: 83.3% (baseline: 100.0%)" and failed the build — but that wasn't a regression. `foundInTop3`'s denominator is all 12 questions, while 2 of them are `"abstain"` cases that structurally can never contribute to its numerator (the abstain branch never increments `foundInTop3`), so 10/12 (83.3%) is the metric's own ceiling, not a shortfall. All 10 non-abstain questions found their expected passage in the top 3, and all 12 got the right abstain/don't-abstain call — the best this script can report either way. The original `{ foundInTop3: 1 }` was an unmeasured placeholder that assumed a ceiling the metric's own formula can't reach; `scripts/eval-retrieval.ts`'s `BASELINES.real` now records what was actually measured, with a comment explaining why 10/12 is the ceiling rather than a 2-question miss.

CI (`.github/workflows/step-08-ci.yml`, scoped to this step's folder) runs `npm run typecheck`, `npm test` and `npm run eval:retrieval` — all with the test embedder, so it needs Neon/D1 secrets but no Cloudflare API token.

## Indexes and cost (build prompt 8)

**EXPLAIN at today's size:** both `policy_passages` and `products.description_embedding` have essentially no rows yet (the sample data is a handful of passages/products per company). `EXPLAIN` on the search query shows a plain `Seq Scan` — a full scan computing the exact distance to every row, which is both exact and, at this size, cheaper than any index (book lesson 19.14: a small table scans quickly and exactly; an index trades exactness for speed, and only pays for itself once a scan is actually expensive).

**The HNSW index** (`db/migrations/0010_hnsw_index.sql`, applied to the shared Neon branch) is added anyway, as the step asks, with `vector_cosine_ops` matching the `<=>` operator the search queries use. It changes nothing today — re-running `EXPLAIN` after creating it still shows `Seq Scan`, confirmed with `scripts/explain-search.ts` — because pgvector lets the planner choose a sequential scan over the index whenever the index would be slower, and at near-zero rows it always would be. It starts to matter once **one company's own row count** gets large (RLS makes this per-`org_id`, not per-table-total) — a rule of thumb is tens of thousands of passages or products for a single company, the point where a full scan actually costs something. HNSW trades a small chance of missing the true nearest neighbor for much faster search past that point; the default `m`/`ef_construction` are used since a cite-or-abstain tool cares more about not citing the wrong thing than about guaranteeing the single closest match, and nothing in `evals/retrieval.json` has shown a need to tune beyond the defaults.

**Applied (2026-12-08).** The dedicated enterprise Neon database (`learn-mcp-step-08-enterprise`) was missing an owner (DDL-capable) connection string in this environment — only its least-privilege `app_user` string was kept, for Hyperdrive's local emulation. Got the `neondb_owner` connection string from the Neon console (Connect → role `neondb_owner` → pooling off, for a direct connection matching `DATABASE_URL`'s own style), added it as `DATABASE_URL_ENTERPRISE` in `.dev.vars`, then ran `scripts/migrate.ts` with `DATABASE_URL` overridden to that value for the one invocation. `schema_migrations` on that database now lists all ten migrations through `0010_hnsw_index.sql` — 0001–0008 were already applied (from when the enterprise database was created alongside this step), so only 0009 and 0010 actually ran.

**Cost estimate, per thousand passages (very rough order of magnitude, not a quote):**
- **Storage:** a `vector(1024)` column is 4 bytes/dimension + a small header ≈ 4–4.1 KB per embedding; 1,000 passages ≈ 4 MB of vector data, plus the `content` text itself and the HNSW index's own graph structure (HNSW typically adds roughly another 1–2× the raw vector size). Call it **~10–15 MB per 1,000 passages** including the index — trivial against Neon's free-tier storage.
- **Workers AI (embedding):** `@cf/baai/bge-m3` is billed per token processed (Workers AI's text-embeddings pricing, checked at the time of writing); a short policy sentence is roughly 10–30 tokens, so 1,000 passages is on the order of 10,000–30,000 tokens to embed once — a small fraction of a cent at published per-neuron/per-token rates. Searches cost the same per-question (one embed call per `search_sales_policy`/`find_products` call), not per-passage, so this cost scales with *query volume*, not stored-passage count.
- The practical cost driver here is query volume (one embed call per search), not storage or the one-time cost of embedding the passages — check Cloudflare's current Workers AI pricing page before quoting a number to a client, since per-token rates change.

## Tests

- `npm run typecheck` — clean.
- `npm test` — **5 test files, 39 tests, all passing** (270.34s; every test opens real Postgres connections to Neon, consistent with step 06/07's own notes on this — one test alone took ~30s). `fileParallelism: false` stays set for the same real-connection-contention reason step 07 found. The usual benign `pg-cloudflare` `"This socket has been closed"` stderr noise appears throughout and is not a failure.
- `src/policy-search.test.ts` (new): `search_sales_policy` and `find_products` each get an own-company exact-text match (distance 0 with the test embedder), a cross-tenant isolation check (one company's exact passage text never surfaces in another company's search), and an abstention check on unrelated text; plus `add_policy_document`'s admin-only refusal for a member.

## Local test environment — five issues found and fixed, in order

Getting `npm test` to run at all against this step's real-Postgres, real-AI-binding setup needed five separate fixes, each verified in isolation before moving to the next:

1. **Hyperdrive's local connection string wasn't reaching the test runner.** `@cloudflare/vitest-plugin` reads `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>` from plain Node `process.env`, before any Worker binding exists — not from `.dev.vars` the way the Worker's own bindings are loaded. Fixed by adding `loadDevVarsIntoProcessEnv()` to the top of `vitest.config.ts`.
2. **The `AI` binding has no local simulator at all.** `remote: false` is rejected outright for it; `remote: true` tries a real Cloudflare connection and hangs indefinitely without real auth (confirmed, then abandoned as a dead end). Fixed by stripping the `ai` key from a generated, test-only copy of `wrangler.jsonc` (`writeTestWranglerConfig`) — safe because tests never call `env.AI` (they use the test embedder).
3. **The generated test config, first written to the OS temp directory, broke `wrangler`'s relative-path resolution** (`"main": "src/index.ts"` resolves against the config file's own directory). Fixed by writing it next to the real `wrangler.jsonc` instead (`.vitest-wrangler.jsonc`, git-ignored, regenerated every run).
4. **A naive `//`-comment stripper broke on `"https://..."` URLs** inside `wrangler.jsonc`'s string values, truncating the JSON and throwing a parse error. Fixed with a string-literal-aware stripper that only treats `//` as a comment starter outside a quoted string.
5. **A full `npm test` run looked hung** (several minutes with no output). It wasn't — a single isolated file took ~84s (first-time esbuild bundling plus slow real-Postgres round trips), confirmed by letting it run to completion rather than assuming failure from silence.

## Still to do (flagged, not silently skipped)

- **Hybrid search** (keyword alongside meaning) — the build prompt asks to try it for product-code-style questions and add it only if the question set shows it helps. Still not attempted: the real-model eval above came back at the metric's own ceiling (10/10 non-abstain questions found, 100% correct abstention), with no sign that keyword search would catch anything semantic search is missing on this question set. Worth revisiting only if a richer, real-world question set (more products, more ambiguous product-code-style questions) later shows a gap hybrid search would actually close — not attempted speculatively against the current small sample set.

## Deploy

**A real bug found and fixed during the first deploy.** `wrangler deploy` initially failed with Cloudflare error 10021, "Disallowed operation called within global scope... generating random values are not allowed within global scope," pointing straight at `src/auth.ts`'s `const secret = env.BETTER_AUTH_SECRET || crypto.randomUUID();` — inherited unchanged from step 4 and, as far as these steps' own NOTES record, never actually exercised by a deploy where `env.BETTER_AUTH_SECRET` was unavailable at module-evaluation time. Setting the `BETTER_AUTH_SECRET` secret on the Worker (`wrangler secret put`, which also had to create the Worker itself, since it didn't exist yet) did **not** fix it — the deployed Workers runtime's own startup validation evaluates top-level module code before any request (and before secrets are necessarily bound there), so any code path that can reach `crypto.randomUUID()` at module scope fails validation regardless of what's actually configured at runtime.

Fixed by removing the random call entirely rather than special-casing it: `auth.ts` now falls back to a fixed, named placeholder (`MISSING_BETTER_AUTH_SECRET`, exported) instead of a random UUID — generating no value, so there's nothing for the runtime to object to — and `index.ts`'s `fetch` handler checks for that exact placeholder on every request, before any auth-dependent work, returning a `500` rather than ever signing anything with it. This keeps the original comment's actual intent (a missing secret must fail *safe*, not fail *open* with a predictable, source-visible signing key) while moving the "what do we do when it's missing" decision from module-load time (where only non-blocking, synchronous code is allowed) to request time (where it's fine to branch on it). The placeholder is harmless for Better Auth's own CLI (`npx auth generate`), which builds the D1 migration schema and never signs anything with the value either way.

This same inherited line should be checked in steps 4 through 7 too — their own NOTES record a successful `wrangler deploy`, but if that happened to be the *first* deploy for each of those Workers as well, it's possible they only avoided this failure because their secret happened to already be set before anything ever tried to read it a different way than here. Worth a quick confirmation rather than assuming it's step-08-only.

`wrangler deploy` then succeeded: `learn-mcp-step-08` is live at the URL above, with bindings for `DB` (D1 auth), `HYPERDRIVE`/`HYPERDRIVE_ENTERPRISE` (shared and dedicated Neon), `AI` (Workers AI), and `SETTINGS_KV`. `curl /mcp` returns `401` as expected (the endpoint is live and the auth gate is active before any credential is presented).

**Try these in Claude and ChatGPT**, as users of two different companies: a policy question in your own words ("can I give a customer a bigger discount than usual?"), a question the policies don't answer (must abstain, e.g. "what's your return policy on software licenses?"), a product search by meaning (e.g. "something for keeping vaccines cold"), and the same question asked by each company, confirming each gets its own company's numbers back.

## Cross-client testing in Claude and ChatGPT — a real bug found and fixed

Tested live against the deployed server (a test account, `claude-step8-tester@karachifoods.test`, on a company with a 3-line `discounts.md` loaded via `add_policy_document`) in both claude.ai and ChatGPT (added as a custom connector, Settings → Plugins → Add → "Add custom MCP server").

**The abstention threshold was too loose.** `search_sales_policy("do you offer free shipping?")` — a question the 3-line discount policy has nothing to do with — did **not** abstain: it returned all three discount lines as if they were relevant. This was exactly the risk flagged, untested, in "Still to do" above (`ABSTAIN_DISTANCE_THRESHOLD = 0.6`, a placeholder never checked against the real `@cf/baai/bge-m3` model).

To see why, `search_sales_policy`'s text output (`src/index.ts`) was changed to include each match's `distance` (it was already in `structuredContent`, but Claude's chat interface only reads the text `content` block, not the structured result — so the model itself had no way to reason about the raw scores it needed to diagnose this). Redeployed, then re-ran the same two questions live:

| Question | On/off-topic | Best match distance | Worst match distance |
| --- | --- | --- | --- |
| "how much can I knock off the price for a regular customer without approval?" | on-topic | 0.336 | 0.431 |
| "what's the maximum markdown I can give a clearance item?" | on-topic | 0.284 | 0.455 |
| "do you offer free shipping?" | off-topic | 0.486 | 0.525 |
| "what are your store hours on weekends?" | off-topic | 0.549 | 0.589 |

On-topic and off-topic distances separate cleanly in the middle (worst on-topic 0.431/0.455 vs. best off-topic 0.486) — the old 0.6 cutoff sat above every one of these matches, so nothing was ever abstained. `ABSTAIN_DISTANCE_THRESHOLD` is now `0.45` (`src/policy-search.ts`), with the real numbers above recorded in a comment next to it. Re-verified live after redeploying: the free-shipping question now abstains in both Claude and ChatGPT, and the discount question still cites all three lines correctly in both.

This is still only one small test document and four probe questions — re-check the cutoff once real policy documents and a broader question set exist (see `evals/retrieval.json`'s `--real` run in "Still to do" above, which would measure this properly instead of four manual probes).

**`find_products`** was also tried live (ChatGPT) with "something for keeping vaccines cold" against the same test company, which has no product catalog loaded — correctly returned `{ abstained: true, matches: [] }` rather than inventing a product.

**ChatGPT connector setup:** Settings → Plugins → Add → "Add custom MCP server" → name, description, server URL (`.../mcp`), Authentication left as `OAuth` → "Create as a plugin" → redirects to this server's own `/consent` page (session already signed in from the Claude.ai test) → Allow. The connector then attaches to a chat via the "+" → tool picker, same as any other ChatGPT connector.

Screenshots:

- `claude.png` — an on-topic discount question in Claude, correctly cited against the 3-line policy document
- `claude-abstain.png` — the free-shipping question in Claude, correctly abstaining after the threshold fix
- `chatgpt.png` — the same on-topic discount question in ChatGPT, correctly cited
- `chatgpt-abstain.png` — the free-shipping question in ChatGPT, correctly abstaining

## Practice questions

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 C, 10 D — **10/10** against the book's answer key.

## Reflection

- **What I learned:** Search quality has to be measured with realistic questions and retrieval accuracy, rather than assuming the embedding model works well.
- **What was hard, and how I got past it:** Workers AI has no local simulator, so I couldn't test the real model locally. I got past it by creating a Workers AI API token and running the retrieval eval against the real bge-m3 model, which found the right passage in the top 3 for 10 of 12 questions.
- **What I'll learn next on my own:** Hybrid search, reranking and other ways to improve retrieval accuracy.
