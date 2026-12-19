# Step 20 notes

Live `/mcp` URL: _not deployed yet_

## Setup

Copied from step 19 (`step-19-done`) by following "Copying a step" in
AGENTS.md: every tracked source and config file, without step 19's
README, notes or screenshots. Worker, queue and Workflow names now start
with `learn-mcp-step-20`, and `evals/manual-passes.json` starts empty, so
step 20 needs its own staging eval pass before production.

Step 20 runs on a **second free Cloudflare account**. The first account
already had 9 of the free plan's 10 D1 databases (steps 13 to 19), and
step 20 needs two more (staging and production). A second account keeps
every earlier step live while it is graded, without deleting anything or
paying for Workers Paid (docs/costs-and-cleanup.md, "The D1 database
limit"). Step 20's CI deploys with its own `STEP_20_CLOUDFLARE_API_TOKEN`
and `STEP_20_CLOUDFLARE_ACCOUNT_ID` secrets for that account.

Neon:

- Staging is the branch `step-20-staging`, copied from `step-19-staging` in
  the `learn-mcp-step-13` project, with auto-delete off.
- Production is a separate Neon project, `learn-mcp-step-20` (branch
  `production`), because the first project had reached the Free plan's
  10 branches. It started empty, with all 17 migrations applied, so it has
  the demo data but none of step 19's production rows.
- Both step 20 databases gave `app_user` a new random password, because
  `db/migrations/0005_app_user_role.sql` has the original one in plain text
  and is committed. Branches for steps 6 to 19 still use that committed
  password.
- Each database is reached through its own Hyperdrive config, with caching
  off.

`compatibilityDate` stays at 2026-12-15: the pinned workerd refuses newer
dates, which stops `npm test` and `cf dev`.

Local check on 2026-12-19: typecheck clean, architecture check passed,
tests 119 passed and 1 skipped (17 files, against `step-20-staging`).
