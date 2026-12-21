# Check of step-20-billing-and-distribution before commit

Checked on 2026-12-21 with the work-checker skill. Pass and fail come from the code's report, [`step-check.md`](step-check.md) (no AI in it, saved unedited). The leads in part 2 are Claude's reading: check each quote yourself before you act on it.

**Where it ran:** the Code tab, with `--live` but **without `--run`**. On this Windows machine the checker's self-test failed 3 of 38 tests:
- "--run reports a passing typecheck": Python can't start `npm` without a shell on Windows (`FileNotFoundError: [WinError 2]`).
- "a saved report carries a valid seal" and "a review below the seal doesn't count as an edit": the self-test reads the saved report without `encoding="utf-8"`, so Windows reads the UTF-8 file in its own code page.

So the typecheck, tests and architecture check were run directly, not through the checker (part 3 has the results). The two seal failures are in the self-test's own read, not in how `stepcheck` saves a report, but treat the seal in `step-check.md` as unconfirmed on Windows.

## 1. What the code found

17 exceptions. For each one, in the code's own words, then the likely cause:

- [ ] **"NOTES.md: no `Route:` line, or more than one route left in it (layout in docs/notes-template.md)"**. Likely because the layout in `docs/notes-template.md` arrived with today's sync from the bootcamp, after these notes were written. Add `Route:` under the live URL (`NOTES.md`, line 3), keeping one route.
- [ ] **"NOTES.md: no `Hours:` line with numbers"**. Same cause. Only you know your hours.
- [ ] **"NOTES.md: no `Practice:` line: step 22's scorer reads it (not graded)"**. You haven't answered step 20's practice questions in NOTES.md. Answer them without AI first; they aren't graded.
- [ ] **10 × "Secrets: looks like …"**. All are in `.dev.vars` (lines 1, 3, 8, 9, 11, 12, 13), `.dev.vars.production` (line 1) and `.dev.vars.example` (lines 56, 57). `.gitignore` lines 26 and 27 (`.dev.vars`, `.dev.vars.*`) ignore the first two, and `git ls-files` lists only `.dev.vars.example`. The two `.example` lines are placeholders: "STRIPE_SECRET_KEY=sk_test_repl…" and "STRIPE_WEBHOOK_SECRET=whsec_replac…". So none was committed. The one secret that *was* exposed is the production webhook signing secret, pasted into a chat; it is being rolled.
- [ ] **"a schema has an ID field that may let the caller choose the company or user: `src\index.ts` line 915 (`userId`)"**. Line 915 is in `list_company_members`'s **output** schema ("userId: z.string().describe(\"The member's user id.\")"); its input is `z.object({})` (line 912). Not a tool input.
- [ ] **"15 files import the driver"**. Only `src/db.ts` line 8 imports it as a value ("import { Client } from \"pg\""). The other 14 use `import type { Client } from "pg"`, which is erased at build. `ARCHITECTURE.md` (lines 99 to 103) says the data layer takes "an already-scoped `client`", which these types describe.
- [ ] **"it answered HTTP 403, not 401"** and **"no `resource_metadata=…` in the WWW-Authenticate header"**. Cloudflare blocks the checker's user agent, not the server: the same `tools/list` sent with `curl` gets "HTTP/1.1 401 Unauthorized" and "WWW-Authenticate: Bearer resource_metadata=\"https://learn-mcp-step-20.tayyabaziz-35ok.workers.dev/.well-known/oauth-protected-resource/mcp\"". With the user agent "Python-urllib/3.12" the same request gets 403 from `Server: cloudflare`. It probably comes from a bot setting on the Cloudflare account; Claude and ChatGPT both signed in today.

## 2. Claude's review: leads to check yourself

One line per Submission checklist item, in the README's order:

- [x] **Fork synced with the bootcamp repo.** Evidence: `git rev-list HEAD..upstream/main` counts 0 after the merge `9174cb9`.
- [x] **All code in the step folder and pushed.** Evidence: the code report shows "Everything is committed | yes", and `origin/main` is `9174cb9`.
- [x] **No secrets committed.** Evidence: see the secrets exceptions above. Only `.dev.vars.example` is tracked.
- [x] **Deployed to your own account, and `/mcp` works.** Evidence: the live 401 with metadata above, and today's calls from claude.ai and ChatGPT.
- [x] **Stripe in test mode, webhook verifies signatures.** Evidence: `src/billing/webhook.ts` line 4: "It trusts nothing until Stripe's signature over the raw body checks out". The production logs showed 400 "Invalid Stripe signature" with the wrong secret and 200 with the right one. `scripts/make-prod-secrets.mjs` refused any key not starting `sk_test_`.
- [x] **Billing tests pass.** All 12 in `src/billing.test.ts` pass (part 3), including "refuses an upgrade from a member who isn't an admin", "changes only the company the session was recorded for, even when the metadata names another", "applies the same event once", "doesn't let an older event undo a newer one", "lets exactly the calls that fit through when twenty arrive at once" and both cancellation tests.
- [x] **The upgrade goes through Checkout (or the link fallback), and a costly action asks first.** Evidence: `screenshots/claude-2-report-confirm.png` (confirmation before a report that uses the whole limit), `claude-5-upgrade-link.png` and `claude-6-stripe-checkout.png`.
- [x] **DISTRIBUTION.md.** Present, with the checklists and submission materials (`NOTES.md`, "Directory submissions (build prompt 6)").
- [x] **Tenant isolation: plans and usage are per company.** The cross-tenant suite (`src/tenant-isolation.test.ts`) and the billing tests pass. The design names the usage object from the company ("`CompanyUsage` … named `org:<orgId>`"), and the webhook finds the company "only from what this server recorded itself" (`src/billing/webhook.ts`, lines 5 to 8). The proof is the billing and cross-tenant tests in part 3.
- [x] **Works in claude.ai.** Evidence: `claude.png`, and `screenshots/claude-1` to `claude-8`.
- [x] **Works in ChatGPT.** Evidence: `chatgpt.png`. Both calls went to the production plugin ("/Stockroom Step 20/…/get_my_plan").
- [x] **Screenshots of a limit being reached and of `get_my_plan` after an upgrade, in Claude and ChatGPT.** Claude: `claude-4-limit-reached.png`, `claude-7-pro-plan.png`. ChatGPT: `chatgpt-1-pro-plan.png`, and `chatgpt-2-limit-reached.png`, added after this check from a second test company on Free. The ChatGPT limit is a different company from the upgrade, and `NOTES.md` says so.
- [x] **NOTES.md starts with the live `/mcp` URL.** Evidence: line 3, and the code report shows "yes".
- [ ] **Reflection in your own words.** The code finds all three lines, but **Claude wrote them at your request**, and the checklist asks for "three lines in your own words". Rewrite them yourself.
- [ ] **Tagged `step-20-done` and pushed.** The tag is on `9174cb9`. Once you change `NOTES.md` (route, hours, practice, reflection), move the tag to the new commit.
- [ ] **Submitted through the form.** Can't tell from the files.

Then any other lead:

- [ ] **Two billing bugs found in the production test, not fixed.** `NOTES.md`, "Bugs found, not fixed yet": a cancellation drops the plan to Free while another subscription is active, and a company that already pays can start a second checkout. They're recorded honestly; a grader may still count them against the billing tests item.
- [ ] **The production webhook secret was exposed in a chat.** Not in the repo, but roll it and set it on production (`npx cf workers secrets update STRIPE_WEBHOOK_SECRET --mode production`).

## 3. Not checked

- **Typecheck, tests, architecture check.** Run directly because the checker's `--run` can't start `npm` on Windows. Typecheck: `npm run typecheck` exited 0. Architecture check: `bash scripts/check-architecture.sh` exited 0 ("Architecture check passed"). Tests: `npx vitest run` exited 0, with "Test Files 18 passed (18)" and "Tests 131 passed | 1 skipped (132)", in 1,640 seconds against Neon. The skipped test is the enterprise-tier routing test in `src/company-tools.test.ts`. All 12 billing tests passed, as did the cross-tenant suite.
- **Screenshots.** Read by Claude, not by code.
- **Deployed secrets.** Not visible to any check.
- **The form submission.** Not visible to any check.

## 4. Your decisions

- [ ] Add the `Route:` and `Hours:` lines, and your `Practice:` answers, to `NOTES.md`.
- [ ] Rewrite the Reflection in your own words.
- [ ] Fix the two billing bugs now (new evals, then production), or leave them recorded for a later change.
- [ ] The checker's Windows bugs are in a bootcamp-owned file (`.claude/skills/work-checker/scripts/check.py`). Don't edit it in your fork; [open an issue](https://github.com/panaversity/learn-mcp/issues) in the bootcamp repo if you want them fixed.
