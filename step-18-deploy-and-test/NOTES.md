# Step 18 notes

Live `/mcp` URL: _not deployed yet_

## Setup (build prompt 1)

Copied from step 17 (source and config only; not step 17's README, NOTES,
screenshots, `node_modules/`, `.wrangler/` or `.dev.vars`) and renamed every
step-17 resource name to step 18. `compatibility_date` is 2026-12-12.

Step 18's own resources, none shared with step 17:

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-18` |
| KV (settings cache) | `learn-mcp-step-18-settings` |
| D1 (sign-in data) | `learn-mcp-step-18-auth`, both auth migrations applied |
| Neon branch | `step-18`, created from `step-17` in the `learn-mcp-step-13` project (inherits its schema, data and the `app_user` role) |
| Hyperdrive | `learn-mcp-step-18`, query caching off, connecting as `app_user` |
| Queues | `learn-mcp-step-18-order-imports`, `-order-imports-dlq`, `learn-mcp-step-18-events`, `-events-dlq` |
| Workflow | `learn-mcp-step-18-sales-report` |

`.dev.vars` is new for this step, with a freshly generated
`BETTER_AUTH_SECRET` and `CONFIRMATION_SEAL_KEY`.

## Environments (build prompts 2 and 3)

No custom domain: production stays on `workers.dev`, since this Cloudflare
account has no domain of its own. Adding one later means a new
`BETTER_AUTH_URL`, so connected clients would have to reconnect (the token
audience is the server's URL; practice question 8).

| | dev | staging | production |
| --- | --- | --- | --- |
| Worker | none (local `wrangler dev`, and the tests) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| URL | `http://localhost:8787` | `https://learn-mcp-step-18-staging.hamzakhanlh207.workers.dev` | `https://learn-mcp-step-18.hamzakhanlh207.workers.dev` |
| Neon branch | `step-18-staging` | `step-18-staging` | `step-18` |
| D1 | local emulation | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| KV | local emulation | `learn-mcp-step-18-staging-settings` | `learn-mcp-step-18-settings` |
| Hyperdrive | `.dev.vars` connection string | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Queues, Workflow | local emulation | `learn-mcp-step-18-staging-*` | `learn-mcp-step-18-*` |

Each environment repeats its own bindings in `wrangler.jsonc` (Wrangler
doesn't inherit them), so no KV namespace, D1 database, Neon branch,
Hyperdrive config, queue or Workflow is shared between environments. The
tests use the top-level (dev) config, which points at staging, so they never
write test companies into production. `.dev.vars` points at
`step-18-staging`; `.dev.vars.production` (git-ignored) holds the `step-18`
connection strings for `npm run migrate:production` only.

Scripts: `npm run deploy:staging` (plain `npm run deploy` also goes to
staging), `npm run deploy:production`, `npm run migrate` (staging Neon) and
`npm run migrate:production`, `npm run d1:migrate:staging` and
`npm run d1:migrate:production`. Worker secrets (`BETTER_AUTH_SECRET`,
`CONFIRMATION_SEAL_KEY`) are set per environment with `wrangler secret put
<NAME> --env staging|production`, with different values in each.

## CI/CD (build prompt 4)

`.github/workflows/step-18-ci.yml`:

1. **test-and-check**, on every push and pull request: typecheck, the full
   test suite (including the cross-tenant suite) against the
   `step-18-staging` Neon branch, and the architecture check.
2. **deploy-staging**, on pushes to `main` only, after the tests pass:
   Neon and D1 migrations for staging, then `npm run deploy:staging`.
3. **eval-gate**, the zero-cost gate: `scripts/check-eval-gate.ts` blocks
   the release unless `evals/manual-passes.json` records a manual pass of
   `evals/prompts.json`, run against staging in claude.ai and ChatGPT, on a
   commit with no later changes to `src/`, `widgets/`, `skills/` or
   `evals/prompts.json`, and at or above the 90% baseline (step 17's 27/30)
   in every client. No Anthropic API key or CI access token is needed. The
   automated `npm run evals` path stays available for anyone with API
   credits.
4. **deploy-production**, after the gate: waits for a manual approval in the
   Actions tab (the `production` environment's required reviewer), then
   runs production's migrations and `npm run deploy:production`.

Release flow: push to `main` → staging deploys → run the manual eval pass
against staging and add it to `evals/manual-passes.json` (with the commit
that was on staging) → push that record → the gate passes → approve
production.

One-off GitHub setup, done by hand in the repo's **Settings**:

- **Secrets and variables → Actions**: `STEP_18_DATABASE_URL` (staging
  owner connection string), `STEP_18_PRODUCTION_DATABASE_URL` (production
  owner connection string), `STEP_18_HYPERDRIVE_CONNECTION_STRING` (staging
  `app_user` connection string), `STEP_18_BETTER_AUTH_SECRET`,
  `STEP_18_CONFIRMATION_SEAL_KEY`, `CLOUDFLARE_ACCOUNT_ID`, and
  `CLOUDFLARE_API_TOKEN` (create it in the Cloudflare dashboard, scoped to
  this account's Workers, D1, KV, Queues, Hyperdrive and Workflows).
- **Environments**: `staging`, and `production` with yourself as a required
  reviewer.

Install note: `npm install` fails on Windows here because the
`better-sqlite3` dev dependency has no prebuilt binary for this Node version
and falls back to compiling, which needs Visual Studio's C++ tools. No code
or test imports it, and step 17's install has no compiled binary for it
either, so this step installs with `npm ci --ignore-scripts`. CI on Ubuntu
is unaffected.
