# Release checklist

How a change reaches clients, and how to undo it. The pipeline
(`.github/workflows/step-18-ci.yml`) does the mechanical parts; this file
is what a person checks around it.

Production: `learn-mcp-step-18` · Staging: `learn-mcp-step-18-staging`

## 1. Before you merge

- [ ] `npm run typecheck`, `npm test` and `bash scripts/check-architecture.sh`
      pass locally (CI runs them again against the staging Neon branch).
- [ ] If tools, schemas, widgets or skills changed: the change is **additive**
      where possible. Keep an old field for a release and say so in the
      changelog, because a renamed field silently breaks clients' saved
      prompts (practice question 6).
- [ ] Database changes are additive migrations in `db/migrations/` (the old
      code must still run on the new schema, since schema deploys first).
- [ ] Nothing secret is staged (`git status`: no `.dev.vars*`).

## 2. Version and changelog

- [ ] One line in the changelog below: what changed and who is affected.
- [ ] The commit message says what changed and why. CI passes the commit SHA
      to `cf deploy --message`, so every Worker version can be traced back to
      its commit.

## 3. Release flow

1. Merge to `main`. CI tests, migrates staging, builds once, and deploys that
   build to **staging**.
2. Run [TEST-PLAN.md](TEST-PLAN.md) against staging in claude.ai, Claude
   Desktop and ChatGPT. Add the result (with the commit staging is running)
   to `evals/manual-passes.json` and push it.
3. The **eval gate** job passes only when the recorded pass is for this code
   (no later changes to `src/`, `widgets/`, `skills/` or
   `evals/prompts.json`) and scores 90% or better in every client.
4. Approve the **production** job in the Actions tab. It migrates production
   (Neon and D1), then deploys the same build.
5. Run the production smoke test (TEST-PLAN.md, section G).

## 4. Gradual rollout (optional, for risky changes)

A normal deploy replaces traffic with 100% of the new version at once. For a
risky change, upload without deploying and shift traffic in steps:

```text
npx cf workers versions list --worker learn-mcp-step-18
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<new>","percentage":10},{"version_id":"<old>","percentage":90}]'
```

Watch the logs, then raise the percentage in a second deployment, or roll
back. Two things to know: Durable Object code updates apply on the new
version's own terms (`--durable-objects-code-update-mode`), and a gradual
rollout is only safe when both versions work against the same database schema.

## 5. What to watch after every release (the first hour)

- [ ] **Error rate and tool-call results.** Workers Logs: `result: "error"` or
      HTTP 5xx rising after the deploy. Compare with the hour before.
- [ ] **Tool-call durations.** A tool that got much slower.
- [ ] **Queues.** Backlog growing, or messages landing in a `-dlq` queue
      (`npx cf queues metrics get <queue-id>`).
- [ ] **Workflow runs.** Runs failing or stuck
      (`npx cf workflows instances list`).
- [ ] **Sign-in.** One real sign-in from each client.

The decision rule: if errors rise and you cannot explain them within a few
minutes, **roll back first, investigate second.** A rollback is quick and
safe; a hotfix through the pipeline is neither while users are broken.

## 6. Rollback

A rollback points production traffic back at the previous Worker version. It
does not touch the database.

```text
npx cf workers deployments list --worker learn-mcp-step-18
npx cf workers versions list --worker learn-mcp-step-18
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<previous version id>","percentage":100}]'
```

Take the `<previous version id>` from the version before the one currently
serving. The dashboard does the same thing: **Workers & Pages → the Worker →
Deployments → ⋯ → Rollback**.

Limits to remember:

- **Secrets.** A rollback is blocked if a secret changed since that version
  (Cloudflare's safety check). Roll back first only when the secret change
  was not part of the bad release; otherwise restore the old secret value too.
- **Database.** Migrations are not undone. This is why schema changes must be
  additive: the old Worker version has to keep working on the new schema.
- **Durable Objects.** Per-user drafts and rate-limit counters keep their
  stored state across a rollback; only the code changes.

After a rollback: tell the team, open an issue with the symptoms and the
commit, and fix forward through the normal pipeline.

## 7. Practice rollback (do this once, on staging)

- [ ] Deploy a harmless change to staging so it has two versions.
- [ ] Run `npx cf workers versions list --worker learn-mcp-step-18-staging`.
- [ ] Roll staging back to the older version with `deployments create` above.
- [ ] Confirm in the logs that requests are now served by the older version
      (its version id appears in the deployment list), and call one tool in a
      client.
- [ ] Re-deploy the latest build through the pipeline.
- [ ] Write in NOTES.md how long it took and what you checked.

## Changelog

| Date | Commit | What changed | Who is affected |
| --- | --- | --- | --- |
| 2026-12-12 | _first release_ | Step 18: staging and production environments, CI/CD, zero-cost eval gate | none (new deployment) |
