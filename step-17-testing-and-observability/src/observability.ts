// Step 17, prompt 5: "log every tool call as structured JSON... enable
// Workers Logs and traces, add custom spans around database/queue/workflow
// calls." See OBSERVABILITY.md for what these two helpers give you in the
// Cloudflare dashboard, and — just as importantly — what they don't.
//
// Both helpers only ever call console.log/console.error with one JSON
// object per line. That's deliberate: wrangler.jsonc's
// observability.enabled: true turns on Workers Logs, which captures every
// console.log/error automatically, indexes it, and lets you search and
// filter in the dashboard — no extra binding, no extra npm package, and
// nothing here can accidentally log a secret or a full personal-data
// field as long as the caller only passes the fields these two types
// declare.

/** One line per finished tools/call, alongside — not instead of —
 * src/audit.ts's audit_log row. audit_log is the durable compliance
 * record (who did what, kept in Postgres, queried by RLS); this is the
 * fast, searchable operational log (how long it took, what kind of error),
 * written straight to Workers Logs with no database round trip of its own. */
export interface ToolCallLogEntry {
  event: "tool_call";
  tool: string;
  userId: string;
  orgId: string;
  requestId: string;
  durationMs: number;
  result: "ok" | "error" | "unknown";
}

export function logToolCall(entry: ToolCallLogEntry): void {
  const line = JSON.stringify(entry);
  // console.error for anything not a clean "ok" — so Workers Logs' own
  // "Errors" filter finds every failed or unclassifiable tool call with no
  // extra setup on your part.
  if (entry.result === "ok") console.log(line);
  else console.error(line);
}

/** Wraps one operation (a Neon query, a queue delivery, a Workflow step's
 * body) as a named span: logs its start, then its end with a duration and
 * whether it threw. This is log-based, not real distributed tracing —
 * there's no span id a dashboard can use to draw a parent/child tree
 * across services, only two JSON lines close together in the same
 * request's log timeline. See OBSERVABILITY.md. */
export async function withSpan<T>(span: string, requestId: string, fn: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  console.log(JSON.stringify({ event: "span_start", span, requestId }));
  try {
    const result = await fn();
    console.log(
      JSON.stringify({ event: "span_end", span, requestId, durationMs: Date.now() - startedAt, ok: true }),
    );
    return result;
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "span_end",
        span,
        requestId,
        durationMs: Date.now() - startedAt,
        ok: false,
        errorType: err instanceof Error ? err.constructor.name : typeof err,
      }),
    );
    throw err;
  }
}
