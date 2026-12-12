# Observability

Where to look when something breaks, and what each place can and can't tell
you. Written for this step (step 17) and kept accurate as this server grows.

## What's turned on

- **`cloudflare.config.ts`'s `observability: { enabled: true }`** turns on
  [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
  Every `console.log`/`console.error` call this Worker makes — including
  every structured JSON line below — is captured automatically, indexed,
  and searchable in the Cloudflare dashboard (**Workers & Pages → your
  Worker → Logs**). No extra binding, no extra npm package.
- **Dashboard traces** (**Workers & Pages → your Worker → Observability →
  Traces**) show, per incoming request, the subrequests Cloudflare's own
  runtime already instruments for you: the fetch itself, D1 queries,
  Hyperdrive/Postgres round trips, KV reads/writes, Durable Object calls,
  queue sends, Workflow starts, and AI binding calls. You get these for
  free, with no code change — this is what to open first for "why was this
  one request slow or did it error".

## What this step adds in code

Two things, both in `src/observability.ts`, both just `console.log`/
`console.error` with one JSON object per line — on purpose, so Workers
Logs picks them up with zero extra configuration:

### 1. A structured log line for every tool call

`logToolCall` writes one line per finished `tools/call`, from the same
place in `src/index.ts`'s `fetch` handler that already writes
`src/audit.ts`'s `audit_log` row (step 16). The two are deliberately
different things:

| | `audit_log` (Postgres, step 16) | the log line (Workers Logs, this step) |
| --- | --- | --- |
| Durable? | Yes — survives forever, queryable with SQL, row-level security scoped | No — Workers Logs retains logs for a limited window (see the dashboard for your plan's retention) |
| What's in it | org, user, tool, result | the same, plus a request id and how long the call took |
| What it's for | "who did what, and when" — a compliance record | "is this tool slow, or erroring more than usual" — an operational signal, searchable fast, with no database round trip of its own |

Shape (see `ToolCallLogEntry` in `src/observability.ts`):

```json
{"event":"tool_call","tool":"create_order","userId":"usr_...","orgId":"org_...","requestId":"...","durationMs":142,"result":"ok"}
```

Only ids, never names or emails — same "no secrets, no full personal data"
rule `audit_log` already follows (AGENTS.md). A non-`"ok"` result logs with
`console.error`, so Workers Logs' own **Errors** filter finds every failed
or unclassifiable tool call without you writing a custom query.

**Search for it:** in the Logs view, filter by `event:tool_call`, then by
`tool:<name>` or `result:error` to narrow down.

### 2. Log-based spans around a few database/queue/Workflow calls

`withSpan(name, requestId, fn)` logs a `span_start` line, runs `fn`, then
logs a `span_end` line with how long it took and whether it threw. Used at:

- `src/index.ts`'s `processImportQueueBatch` — around the per-batch write
  (`import.process_batch`).
- `src/index.ts`'s `processEventsQueueBatch` — around delivering one event
  (`events.deliver`).
- `src/sales-report-workflow.ts`'s `save-report` and `publish-report`
  steps (`sales_report.save`, `sales_report.publish`) — the Workflow's own
  two consequential writes.

**This is not real distributed tracing.** There's no span id a dashboard
can use to draw a parent/child tree across services, no OpenTelemetry
export, and no automatic propagation across a queue or Workflow boundary —
just two JSON lines, close together in time, sharing the same
`requestId` string so you can grep them back together by eye. For a
request's *automatic* trace (the fetch, the DB calls, the queue send, with
real timing and no code change at all), use the dashboard's **Traces**
view instead — that's the real tracing this step relies on; the spans here
only add detail *inside* one already-traced operation that the automatic
trace can't see into (e.g. "the batch write took 400ms, but was any of
that one slow row or the whole batch?").

**Search for it:** filter by `event:span_start` or `event:span_end`, then
by `span:<name>`; match up a pair by `requestId`.

## A worked example: a slow or failing `create_order`

1. **Traces** view, filtered to around when the user reports the problem —
   find the slow/erroring request, see which subrequest (the Hyperdrive
   query, most likely) took the time or threw.
2. **Logs** view, filter `event:tool_call AND tool:create_order`, sort by
   `durationMs` — is this one request an outlier, or is every
   `create_order` call this slow (a real regression, not a blip)?
3. If the slow part is inside a queue/Workflow step rather than the
   request itself (e.g. a stuck bulk import), filter `event:span_start OR
   event:span_end` and `span:import.process_batch` — find the
   `span_start` with no matching `span_end` yet, or a `span_end` with
   `"ok":false` and read its `errorType`.
4. For "who actually did this and was it the right call", `audit_log` in
   Postgres is still the record of truth — the two tools above only get you
   there faster.

## Limits worth knowing

- Workers Logs has a retention window set by your Cloudflare plan — it is
  not a permanent record. `audit_log` is the permanent one.
- `console.log`/`console.error` calls inside a Durable Object
  (`src/user-state.ts`, `src/company-events.ts`) are captured the same way,
  but this step adds no structured lines there yet — their state changes
  are small and local enough that the automatic Traces view already shows
  what you need.
- None of this replaces the eval set (`evals/`) for "did the model pick the
  right tool" — that's a modeling question, not an operational one, and
  these logs only ever see tools that were actually called.
