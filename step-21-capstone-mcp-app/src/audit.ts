// Step 16, prompt 6: "an audit log of tool calls (user, tool, time, result,
// never secrets or full personal data)".
//
// Written centrally, from one place in src/index.ts's fetch handler, rather
// than inside each of this server's ~30 tool handlers — a tool added later
// gets logged automatically instead of only if whoever wrote it remembered
// to add a call. The handler there already knows the caller (TenantContext,
// resolved fresh on every request) and the raw request/response bodies;
// these two helpers only need to look at those.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { forTenant } from "./tenant-router";
import type { TenantContext } from "./tenant";

/** Reads a /mcp POST body and returns the tool name if (and only if) this
 * request is a tools/call — every other JSON-RPC method (tools/list,
 * resources/*, initialize, ...) isn't a "tool call" and isn't audited. */
export function extractToolCallName(requestBody: string): string | null {
  try {
    const parsed: unknown = JSON.parse(requestBody);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { method?: unknown }).method === "tools/call" &&
      typeof (parsed as { params?: { name?: unknown } }).params?.name === "string"
    ) {
      return (parsed as { params: { name: string } }).params.name;
    }
  } catch {
    // Not JSON (or not a single JSON-RPC object) — nothing to audit.
  }
  return null;
}

/** Reads a tools/call response's own SSE ("data: {...}") or plain-JSON body
 * and classifies it, without assuming any particular tool's shape: a
 * JSON-RPC-level error, or a successful call whose own CallToolResult set
 * isError, is "error"; anything else parseable with a result is "ok". A
 * body this can't parse at all (never seen in this server's own tests, but
 * nothing here should throw over it) is "unknown" rather than a guess. */
export function classifyToolCallResult(responseBody: string): "ok" | "error" | "unknown" {
  const dataLine = responseBody.split("\n").find((line) => line.startsWith("data:"));
  const raw = dataLine ? dataLine.slice("data:".length).trim() : responseBody.trim();
  try {
    const payload = JSON.parse(raw) as { error?: unknown; result?: CallToolResult };
    if (payload.error) return "error";
    if (payload.result) return payload.result.isError ? "error" : "ok";
  } catch {
    // Fall through to "unknown" below.
  }
  return "unknown";
}

/** Writes one audit_log row (db/migrations/0017_audit_log.sql). Called from
 * ctx.waitUntil after the real response is already on its way to the
 * caller, so a failure here must never throw back into that response path
 * — logged and swallowed, same as this codebase's other best-effort
 * background writes (e.g. events.ts's delivery failures). */
/** The identity the purchase-order Workflow acts under: no person is behind
 * its automatic steps, so the audit log says so (book lesson 20.14). */
export const PO_WORKFLOW_IDENTITY = "service:po-workflow";

/** One audit row for an action the Workflow took by itself (an automatic
 * approval, marking an order sent, a reminder, a refusal). Best-effort, like
 * recordToolCallAudit: a failed audit write is logged, never thrown into
 * the Workflow step, so it can't make a step retry and act twice. */
export async function recordServiceAudit(
  ctx: Pick<TenantContext, "env" | "orgId">,
  action: string,
  result: "ok" | "error",
): Promise<void> {
  try {
    await forTenant(ctx, (client) =>
      client.query("INSERT INTO audit_log (org_id, user_id, tool_name, result) VALUES ($1, $2, $3, $4)", [
        ctx.orgId,
        PO_WORKFLOW_IDENTITY,
        action,
        result,
      ]),
    );
  } catch (err) {
    console.error(`audit log write failed for workflow action ${action}:`, err);
  }
}

export async function recordToolCallAudit(caller: TenantContext, toolName: string, result: "ok" | "error" | "unknown"): Promise<void> {
  try {
    await forTenant(caller, (client) =>
      client.query("INSERT INTO audit_log (org_id, user_id, tool_name, result) VALUES ($1, $2, $3, $4)", [
        caller.orgId,
        caller.userId,
        toolName,
        result,
      ]),
    );
  } catch (err) {
    console.error(`audit log write failed for tool ${toolName}:`, err);
  }
}
