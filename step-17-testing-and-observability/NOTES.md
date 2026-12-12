# Step 17 notes

Live `/mcp` URL: https://learn-mcp-step-17.hamzakhanlh207.workers.dev/mcp

Deployed 2026-12-11. Production secrets (`BETTER_AUTH_SECRET`,
`CONFIRMATION_SEAL_KEY`) are freshly generated values set with `wrangler
secret put`, distinct from the local `.dev.vars` values — never copied
from one to the other. The four queues
(`learn-mcp-step-17-order-imports[-dlq]`, `learn-mcp-step-17-events[-dlq]`)
had to be created by hand with `wrangler queues create` before the first
deploy — they aren't provisioned automatically by `wrangler deploy` the way
the D1/KV/Hyperdrive bindings were when this step was copied from step 16.

## Architecture check: proof it actually fails (build prompt 6)

To confirm `scripts/check-architecture.sh` isn't just passing by accident,
I deliberately broke rule 1 ("only `src/db.ts` opens a Postgres connection
or sets the tenant"), ran the check, confirmed it failed with a clear
message, then reverted the change (nothing below is in the committed
code).

**The change:** in `src/index.ts`, changed `import type { Client } from
"pg";` to a value import (`import { Client } from "pg";`), and added
`new Client();` as the first line of the `describe_schema` tool's handler
— a realistic version of a mistake someone could actually make (importing
the type for a parameter annotation, then later "just quickly" using the
same import to open a connection directly instead of going through
`forTenant`).

**The check's output, before the revert:**

```
$ bash scripts/check-architecture.sh
ARCHITECTURE VIOLATION: rule 1 — only src/db.ts may open a Postgres connection or set app.tenant_id. Found elsewhere in:
src/index.ts

1 architecture violation(s) found.
```

Exit code: `1`. After reverting both edits, the same command prints
`Architecture check passed (see this script's own top comment for what it
can't catch).` and exits `0` — confirmed with `git diff --stat src/index.ts`
showing no changes left behind.

## Testing

`npm test`: 115 passed, 1 skipped (116) — inherited from step 16 and still
passing after this step's copy/rename, plus the observability wiring
(`src/observability.ts`) added in this step. Several transient
`Postgres client error: TypeError: This socket has been closed.` failures
were seen across different runs (once during the step-16→17 copy, once on
this step's first post-copy run, once in `src/tasks.test.ts`'s confirmation
timeout test after the observability wiring landed); every one cleared on
an immediate rerun with no code change. `src/tasks.test.ts`'s own test
comment documents this exact race under heavy concurrent DB load from the
rest of the suite — this is the local Hyperdrive emulation being
occasionally flaky, not a real regression.

**CI flake: root cause found and fixed.** The "accepted flake" write-ups
below were wrong about the cause, and are kept as a record of the
investigation. The real bug was in the test itself. Disposing a
`introspectWorkflowInstance` introspector **aborts the Workflow instance**:
the plugin's `dispose()` calls `workflow.unsafeAbort(instanceId, "Instance
dispose")`. You can read this in
`node_modules/@cloudflare/vitest-plugin/dist/worker/lib/cloudflare/test-internal.mjs`.
The test forced the event timeout inside a retry loop with a per-attempt
`await using instance = ...`. So whenever the first `forceEventTimeout`
landed before the engine reached `waitForEvent`, the end of that loop
iteration aborted the run, and every later retry acted on a dead instance.
That explains why `result` never turned `cancelled`, why the instance later
came back `instance.not_found`, and why no change to timeouts, poll
intervals, retry backoff, Postgres connection retries or test order ever
fixed it. (The `Postgres client error: This socket has been closed` lines
are harmless noise logged after `client.end()`. They appear in passing runs
too.)

Fix: the test now calls `introspectWorkflow(env.SALES_REPORT_WORKFLOW)` and
`modifyAll(m => { m.disableRetryDelays(); m.forceEventTimeout({ name:
"size-confirmation" }) })` *before* `generate_sales_report` creates the
instance, and keeps that one introspector for the whole test. The forced
timeout is registered in advance and fires when the step is reached, so
there is no race and no retry loop. The test now finishes in seconds rather
than minutes, and the whole file passes (6/6). Lesson: never put `await
using` for an instance introspector inside a loop. Scope it to the test.

**Earlier investigation (superseded):**
`src/tasks.test.ts`'s `"cancels on its own once the confirmation wait
times out"` test failed in GitHub Actions CI even after the local suite was
green. Diagnosed with a temporary status-logging probe (not committed):
confirmed the Workflow instance really was still inside
`mark-waiting-confirmation`'s own retries (status `"running"`, not yet
`"waiting"`) when the first `forceEventTimeout` landed — exactly the race
the test's own comment already describes, not a new bug. Two real fixes
were applied and kept (`step-17-testing-and-observability` commit
`step-17: reduce Postgres connection churn and widen retry budget in the
confirmation-timeout test`): the poll interval in `pollTask` went from
250ms to 1000ms (db.ts opens an unpooled connection per call, so a tight
poll loop multiplies connection churn), and the test's own retry budget
widened (10s→20s per attempt, 280s→480s overall). Both reduce how often a
slow connection to the Neon branch tips this test past its budget, and the
test passed twice in a row locally afterward (~25-30s each) — but CI run
[#3](https://github.com/TayyabAziz11/learn-mcp/actions/runs/48804425852)
on commit `5d56165` still failed the same way once, confirming the
dependency is real and can't be fully removed from test code: nothing here
controls how fast a real network round trip to Neon completes. Decision:
document and accept, rather than keep widening timeouts — a single-test
failure here, on an otherwise-green run, should be treated as infra
flakiness and retried, not read as a regression.

**Follow-up attempt (same session, later):** tried a deeper fix —
`src/tasks.test.ts` now also disables the Workflow instance's retry
backoff delays (`instance.modify(m => m.disableRetryDelays())`,
right after `generate_sales_report` returns) on the theory that a dropped
connection in `mark-waiting-confirmation` was sleeping through real
exponential backoff (no `retries.*` is set on that `step.do`, so it uses
the engine's default) rather than just losing "a moment" to the documented
race. Measured real effect: on a lightly-loaded run this cut the test from
~570-580s (failing) to ~170s (passing); introspecting the instance
immediately (before the engine's first tick) also turned up a second, worse
bug — an uncaught `instance.not_found`/`"Engine was never started"`
exception that corrupted the shared Miniflare Workflows runtime for every
later test in the file — fixed by retrying that one early introspection
call for up to 2.5s instead of letting it throw. Both fixes are kept: they
are real, verified improvements with no downside found. But repeated full
local runs after both fixes still failed this test at least once under
real concurrent DB load from the rest of the file (same assertion, full
480s budget used, no cascading corruption this time) — meaning the
remaining flakiness isn't retry-backoff timing either, it's most likely
`mark-waiting-confirmation` simply waiting to *acquire* a Postgres
connection against this Neon branch's own connection-capacity limits under
concurrent load, which test-code retry/timeout tuning cannot control.
Decision, confirmed again: keep both real fixes, continue to accept the
residual flakiness as tied to live Neon connection capacity rather than
chase a guarantee no test-code change can deliver.

## Cross-client testing (build prompt 7)

**Claude (claude.ai):** added `https://learn-mcp-step-17.hamzakhanlh207.workers.dev/mcp`
as a custom connector named "Stockroom Step 17" (had to remove the old
Step 16 connector first — the plan allows only one active custom
connector), signed in, and ran real tool calls: `list_orders` (empty
company, correctly scoped — "You belong to one company... I listed its
orders, and none came back"), then `get_company_settings` and
`describe_schema`, both requiring and getting the tool-approval prompt
in Claude's own UI before running. See `claude.png`.

While those two calls ran, I had `wrangler tail learn-mcp-step-17`
streaming live. The structured logging from `src/observability.ts` showed
up exactly as designed:

```
POST .../mcp - Ok @ 12/11/2026, 4:56:58 PM
  (error) Postgres client error: TypeError: This socket has been closed.
  (error) Postgres client error: TypeError: This socket has been closed.
  (log) {"event":"tool_call","tool":"get_company_settings","userId":"NhUm...","orgId":"LkH5...","requestId":"7ccb260a-...","durationMs":318,"result":"ok"}
POST .../mcp - Ok @ 12/11/2026, 4:57:08 PM
  (error) Postgres client error: TypeError: This socket has been closed.
  (error) Postgres client error: TypeError: This socket has been closed.
  (log) {"event":"tool_call","tool":"describe_schema","userId":"NhUm...","orgId":"LkH5...","requestId":"9c35...","durationMs":201,"result":"ok"}
```

This is a real, live example of exactly the distinction `OBSERVABILITY.md`
draws: the `Postgres client error` lines are the same benign Hyperdrive
socket-reuse noise seen locally in tests (pg-cloudflare logging a stale
pooled connection before transparently reconnecting) — not a failure, since
`result:"ok"` and a normal HTTP 200 confirm the call actually succeeded.
The `event:"tool_call"` line is what actually answers "did this work, for
whom, and how long did it take."

**ChatGPT:** added as a custom MCP server ("Stockroom Step 17", `Add custom
MCP server`, Authentication: OAuth, default permission "Allow low-risk
tools"), authorized the OAuth consent screen, then asked the same kind of
question. All three tools it chose — `list_my_companies`,
`get_company_settings`, `describe_schema` — ran without an approval prompt
(they're read-only, under ChatGPT's "low-risk tools" default) and returned
real data: company settings (USD, fiscal year starts January 1, sales
threshold $0) and the five-table schema. See `chatgpt.png`.

The same `wrangler tail` session (left running across both clients) caught
the full flow, including the OAuth token exchange:

```
POST .../api/auth/oauth2/token - Ok @ 12/11/2026, 5:01:04 PM
  (warn) ... Rate limiting could not determine a client IP ...
GET .../.well-known/oauth-protected-resource/mcp - Ok
GET .../.well-known/oauth-authorization-server/api/auth - Ok
GET .../api/auth/.well-known/openid-configuration - Ok
GET .../api/auth/oauth2/userinfo - Ok
POST .../mcp - Ok @ 12/11/2026, 5:01:29 PM
  (log) {"event":"tool_call","tool":"list_my_companies",...,"result":"ok"}
POST .../mcp - Ok @ 12/11/2026, 5:01:29 PM
  (log) {"event":"tool_call","tool":"get_company_settings",...,"result":"ok"}
POST .../mcp - Ok @ 12/11/2026, 5:01:29 PM
  (log) {"event":"tool_call","tool":"describe_schema",...,"durationMs":1566,"result":"ok"}
```

The Better Auth rate-limiter warning ("could not determine a client IP")
is expected on `workers.dev` without a trusted-proxy header configured —
noted here, not fixed, since it's informational and the rate limiter still
works (it falls back to a shared bucket rather than failing open).

## Evals

Full writeup: `evals/results.md`.

**Why manual, not automated:** this step's CIMD-only OAuth config (see
`src/cimd-transport.ts`) has no non-interactive client-credentials/DCR path,
so `scripts/eval-tools.ts`'s HTTP client can never obtain a token on its
own — both automated rows in `evals/results.md` (`choice` and `run`) stay
"not yet run" for that reason, not because anything is broken. Demo data for
the manual pass came from `scripts/seed-company.ts`, run once against the
step's Neon branch.

**What I did instead:** ran all 30 `evals/prompts.json` prompts, in order,
exact wording, against both real connectors — claude.ai's "Stockroom Step
17" connector and ChatGPT's custom MCP server of the same name — this is the
README-sanctioned fallback for exactly this situation.

**Known limitation carried through both runs:** `find_products` and
`add_policy_document` can't be fully verified (no embeddings exist, since
`WORKERS_AI_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` are unset in `.dev.vars`) —
both correctly chose their tool and behaved safely (abstain / "0 passages
added"), which is the expected behavior given missing credentials, not a
failure.

**ChatGPT-specific wrinkle:** ChatGPT's free-tier context window filled up
twice mid-run (after prompt 10, and again after prompt 21's send), each
time forcing "New chat, continued with an automatic summary of this
conversation" rather than one continuous thread the way claude.ai allowed.
This briefly obscured whether `clear_draft` (prompt 20) actually completed
before the window reset — it hadn't — which is why prompt 21's `submit_draft`
legitimately placed a real order instead of hitting an empty draft; see
`evals/results.md`'s row for #21.

**Results:** claude.ai 27/30 PASS (FAIL: #2 wrong tool, #21 and #26 no tool
called). ChatGPT 27/29 PASS of prompts actually sent (FAIL: #2, #4 no tool
called; #26 — the "approve and publish the report" write action — was never
sent at all, because Claude Code's own auto-mode permission layer refused to
let the browser agent send it, correctly treating it as the same kind of
destructive write action the eval's own rules already say to recommend
denying). Full per-prompt table and the tool-overlap findings (including a
newly observed "no tool called at all" failure pattern, distinct from
wrong-tool-chosen) are in `evals/results.md`.

**Real side effects from the eval run, left as-is (not reversed):** company
currency is now EUR, fiscal year starts July 1, sales target playbook entry
set to "$500,000 this quarter", two pending invites
(`priya@example.com` admin, `sara@example.com` member), and one real order
placed for Sialkot Exports (Copper Wire 10m ×10, $4,200.00) from ChatGPT's
prompt 21. Both sales reports created during the run (one single-year, one
multi-year) sit in `waiting_approval` and were never published — `approve_report`
was deliberately never actually executed against the real server on either
client, per the eval's own "write-tool prompts are choice-only" rule.

## Reflection

**What I learned:** that a clean test suite and a clean `tsc` run don't
answer "does the model actually pick the right tool" — only an eval set
built from realistic prompts does, which is why this step keeps the eval
set (what *should* happen) separate from `OBSERVABILITY.md`'s logs/spans
(what *did* happen for one real call). I also learned that an architecture
check built from grep/awk is only as good as the heuristic behind it —
writing rule 3/4's sliding-window check, finding it false-positive on real
code, and fixing it was more instructive than if it had just worked first
try.

**What was hard, and how I got past it:** proving the architecture check
actually fails was harder than it looked. My first attempt (a renamed
import alias) passed the check even though I'd broken rule 1 — because the
regex matches `new Client(`, and a renamed import never produces that
literal text. That's a false negative that would have let me believe the
check works when it doesn't. I caught it by asking "would this actually
match the pattern I wrote?" before trusting the result, redid it with a
realistic mistake (reusing an existing type-only import as a value import),
and only then trusted the proof in this file.

**What I'll learn next on my own:** step 18 moves from "does this one
server work" to "is it actually deployed and cross-tested properly" at a
broader scale, and I want to read more about Cloudflare's real distributed
tracing (not just the log-based spans this step adds) before I need it for
a production incident.
