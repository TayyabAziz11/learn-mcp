# Step 18 notes

Live `/mcp` URL: https://learn-mcp-step-18.hamzakhanlh207.workers.dev/mcp (production; staging: https://learn-mcp-step-18-staging.hamzakhanlh207.workers.dev/mcp)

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
| Worker | none (local `cf dev`, and the tests) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| URL | `http://localhost:8787` | `https://learn-mcp-step-18-staging.hamzakhanlh207.workers.dev` | `https://learn-mcp-step-18.hamzakhanlh207.workers.dev` |
| Neon branch | `step-18-staging` | `step-18-staging` | `step-18` |
| D1 | local emulation | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| KV | local emulation | `learn-mcp-step-18-staging-settings` | `learn-mcp-step-18-settings` |
| Hyperdrive | `.dev.vars` connection string | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Queues, Workflow | local emulation | `learn-mcp-step-18-staging-*` | `learn-mcp-step-18-*` |

`cloudflare.config.ts` is one `switch` on the mode that picks each
environment's resources and builds the same Worker from them (programmatic
config doesn't merge environments), so no KV namespace, D1 database, Neon
branch, Hyperdrive config, queue or Workflow is shared between environments.
The tests run in the `test` mode, which uses the dev resources (staging's),
so they never write test companies into production. `.dev.vars` points at
`step-18-staging`; `.dev.vars.production` (git-ignored) holds the `step-18`
connection strings for `npm run migrate:production` only.

Every deploy names its mode: with no `--mode`, `cf build` and `cf deploy`
default to `production`. Scripts: `npm run deploy:staging` (plain
`npm run deploy` also goes to staging), `npm run deploy:production`,
`npm run migrate` (staging Neon) and `npm run migrate:production`,
`npm run d1:migrate:staging` and `npm run d1:migrate:production`. Worker
secrets (`BETTER_AUTH_SECRET` and `CONFIRMATION_SEAL_KEY`, declared with
`bindings.secret()`) are set per environment with
`npx cf workers secrets update <NAME> --mode staging|production`, typed by
hand in your own terminal, with different values in each.

## Moving to the Cloudflare CLI (cf 1.1)

The bootcamp switched from Wrangler to `cf` while this step was in progress.
Converted with `cf migrate` (after committing the Wrangler version), then:

- `cloudflare.config.ts` rewritten as one `switch (mode)` (modes:
  `production`, `staging`, and `development`/`test`/none for local use);
  `wrangler.jsonc`, `wrangler.config.ts`, `worker-configuration.d.ts` and the
  `wrangler` dependency removed.
- Built with Cloudflare's Vite plugin (`vite.config.ts`, which also holds
  the `zod/v4` alias and serves dev on port 8787 to match `BETTER_AUTH_URL`).
- Types from `npx cf workers types` (`.cloudflare/types`, git-ignored). The
  config imports `src/index.ts` with `{ type: "cf-worker" }`, so the Worker's
  own Durable Objects are reached through the typed `exports.UserState` and
  `exports.CompanyEvents` from `cloudflare:workers` instead of env bindings.
  The Worker's default export is annotated as `ExportedHandler<Env>` to
  break a type cycle (Env is inferred from the module that uses it).
  `src/env.d.ts` types the optional Google credentials and the test-only
  `DATABASE_URL`.
- Tests read `cloudflare.config.ts` through the Vitest plugin's
  `config: true`, with remote bindings off; the config leaves the Workers AI
  binding out in the `test` mode instead of stripping a copy of the config.
- CI builds once with `cf build --mode <env>` and deploys that build with
  `cf deploy --prebuilt --mode <env>`.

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

## Rollback practice on staging (RELEASE.md §7), 2026-12-16

Staging already had several versions from CI deploys, so no extra "harmless
change" was needed.

| Time (UTC) | Action |
| --- | --- |
| 06:19:52 | Listed deployments and versions. Serving: `eadd97fc` (commit 1494413). Previous: `e6bcb7d3` (commit 9a7ee94, same server code). |
| 06:20:39 | `npx cf workers deployments create --worker learn-mcp-step-18-staging --strategy percentage --versions '[{"version_id":"e6bcb7d3-…","percentage":100}]'`. Deployment list showed `e6bcb7d3@100`. |
| 06:21 | Called `list_my_companies` from ChatGPT (Stockroom Step 18 Staging): returned my company, role admin. |
| 06:21:41 | Workers Logs for the last 4 minutes: all 8 requests had `scriptVersion` `e6bcb7d3`, including the `list_my_companies` call with `result: ok`. |
| 06:21:59 | Rolled forward to the pipeline-built `eadd97fc` with the same command; deployment list showed `eadd97fc@100`. |

**How long it took:** under one minute from the rollback command to the old
version serving traffic; about two minutes for the whole drill including
the checks.

**What I checked:** the active deployment in `deployments list`, the
`scriptVersion` on every log line after the switch, and one real tool call
in a client.

**What I'd note for a real incident:** I rolled forward with
`deployments create` pointing at the version CI had already built and
tested, rather than re-running the pipeline. Re-running it would redeploy
the same commit and also re-run `deploy-production`, which needs approval
again. No secrets had changed between the two versions, so Cloudflare's
secret check did not block the rollback. No migrations differed, so the
database needed nothing.

## Reflection

> Draft written with Claude from what happened in this step. Edit it into
> your own words before you submit it.

**What I learned:** that "the tests pass" and "the release is safe" are
different claims. The CI pipeline (tests → staging → eval gate → approved
production deploy) only means something because each stage checks a
different thing: the tests check the code, the eval gate checks that a
recorded staging pass covers exactly the code being released, and the
production approval leaves the final call to a person. I also learned that a
cross-client run is only as good as its test data. Four claude.ai prompts
first "failed" because an earlier prompt had left state behind (the currency
already EUR, a draft already cleared) or because the prompt used a
placeholder id. None were wrong tool choices, and I had to tell those apart
before deciding what to fix.

**What was hard, and how I got past it:**

- Prompt 7 kept choosing `add_to_draft` + `submit_draft` instead of
  `create_order`. The fix was in the tool descriptions, not the prompt:
  each now says when to use it and when to use the other.
- The audit-log row-level security test went red in CI. It connected as the
  Neon owner, which has BYPASSRLS, so it could never have tested RLS. It
  only ever passed by luck of timing. Switching it to the Hyperdrive
  `app_user` role made it a real test.
- My local machine couldn't reach Neon on port 5432 one day. I checked
  the audit log over Neon's HTTPS query endpoint instead of skipping the
  check.
- I hit free-plan limits (claude.ai messages, ChatGPT context, one custom
  connector) and worked around each one without changing what was tested.

**What I'll learn next on my own:** automating the cross-client eval
through the Claude API's MCP connector, so the gate doesn't depend on
clicking through 30 prompts by hand. I also want to learn safe
expand-and-contract database migrations, because a rollback only works if
the old Worker version still runs on the new schema.
