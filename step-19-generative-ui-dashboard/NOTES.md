# Step 19 notes

Live `/mcp` URL: _not deployed yet_

## Setup (build prompt 1)

Copied from step 18 (its tracked source and config only; not step 18's
README, NOTES, screenshots, `node_modules/`, `.cloudflare/` or `.dev.vars*`)
and renamed every step-18 resource name to step 19. `compatibilityDate` is
2026-12-15, not today (2026-12-16): the local runtime in this step's pinned
`workerd` refuses any date newer than 2026-12-15, and the tests failed to
start with it. Step 18's staging/production split is kept, so step 19 has two
of everything, none shared with step 18.

| | staging | production |
| --- | --- | --- |
| Worker | `learn-mcp-step-19-staging` | `learn-mcp-step-19` |
| D1 (sign-in data, both auth migrations applied) | `learn-mcp-step-19-staging-auth` | `learn-mcp-step-19-auth` |
| KV (settings cache) | `learn-mcp-step-19-staging-settings` | `learn-mcp-step-19-settings` |
| Neon branch | `step-19-staging`, from `step-18-staging` | `step-19`, from `step-18` |
| Hyperdrive (query caching off, as `app_user`) | `learn-mcp-step-19-staging` (`8fc37ab6…`) | `learn-mcp-step-19` (`0e09159b…`) |
| Queues | `learn-mcp-step-19-staging-order-imports`, `-dlq`, `-events`, `-events-dlq` | `learn-mcp-step-19-order-imports`, `-dlq`, `-events`, `-events-dlq` |
| Workflow | `learn-mcp-step-19-staging-sales-report` | `learn-mcp-step-19-sales-report` |

CI: `.github/workflows/step-19-ci.yml`, the same pipeline as step 18 (tests →
staging → eval gate → approved production), reading `STEP_19_*` repository
secrets. `evals/manual-passes.json` starts empty, so the gate blocks
production until step 19's own staging pass is recorded.

`.dev.vars` is new for this step, with a freshly generated
`BETTER_AUTH_SECRET` and `CONFIRMATION_SEAL_KEY`.
