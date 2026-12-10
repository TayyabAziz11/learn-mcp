// The MCP Tasks extension (io.modelcontextprotocol/tasks, Beta, protocol
// revision 2026-07-28 — https://modelcontextprotocol.io/extensions/tasks/overview),
// layered on top of the step 13 generate_sales_report Workflow and its
// sales_reports table (src/sales-report-workflow.ts, src/sales-report-queries.ts).
// One task = one Workflow instance = one sales_reports row, all sharing the
// same id, so a stateless Worker can answer tasks/get for any task from any
// request without keeping anything in memory.
//
// A real limitation, found by reading the installed @modelcontextprotocol/server
// SDK (v2.4.0) rather than assumed: its tools/call dispatch (Server#_wrapHandler,
// dist/mcp-oHn3ureC.mjs) validates every tools/call result against the plain
// CallToolResult wire schema, with one carved-out exception for
// `resultType: "input_required"` (the SDK's own, different, multi-round-trip
// elicitation pattern — AGENTS.md's "stateless input_required pattern"). There is
// no such exception for `resultType: "task"`, so a tool handler cannot yet
// return a spec-shaped CreateTaskResult — the SDK's own type declarations say so
// too ("Task methods ... have no SDK runtime"). generate_sales_report (src/index.ts)
// therefore returns its task handle as plain structuredContent instead, while the
// three methods below — tasks/get, tasks/cancel, tasks/update — are genuine,
// spec-shaped custom JSON-RPC methods, registered with Server#setRequestHandler's
// generic 3-arg path, which (confirmed by reading the same file) has no such
// restriction: it dispatches any method string with no era-gating or result
// validation at all. This is exactly how a Beta extension is meant to be used
// ahead of full SDK support, not a workaround — and why the Learn first note
// above says to check the client support matrix and keep the fallback tools.
import { z } from "zod";
import type { Client } from "pg";
import { getCaller, type TenantContext } from "./tenant";
import { forTenant } from "./tenant-router";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
/** The one outstanding input request a sales-report task ever has. */
const CONFIRM_SIZE_KEY = "confirm-report-size";
// Tasks are never deleted early — ttlMs is informational only (how long a
// client should expect to poll), not enforced here.
const TASK_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const POLL_INTERVAL_MS = 3000;

/** Reads whether the client declared Tasks support on this request's own
 * `_meta`, per the spec: "Never return a task to a client that did not
 * declare support." Checked before generate_sales_report decides whether
 * to answer with a task handle or fall back to the step 13 shape.
 *
 * The SDK's `ctx.mcpReq` lifts the reserved `io.modelcontextprotocol/*`
 * envelope keys (client capabilities included) out of `_meta` into
 * `ctx.mcpReq.envelope` — but the installed version's own bundled type
 * declarations show that shape as an empty `{}` (a rollup artifact, not a
 * real absence: the lifting code reads the same `CLIENT_CAPABILITIES_META_KEY`
 * constant this file does). Reading both the lifted `envelope` and the raw
 * `_meta` here is defensive, not a guess at two competing designs — if
 * neither carries it, this correctly falls through to "no capability",
 * which is always the safe default (generate_sales_report just behaves
 * like the step 13 fallback instead of handing a task handle to a client
 * that never asked for one). */
export function hasTaskCapability(mcpReq: {
  envelope?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}): boolean {
  const caps =
    (mcpReq.envelope?.clientCapabilities as Record<string, unknown> | undefined) ??
    (mcpReq._meta?.[CLIENT_CAPABILITIES_META_KEY] as Record<string, unknown> | undefined);
  if (!caps || typeof caps !== "object") return false;
  const extensions = caps.extensions;
  return !!extensions && typeof extensions === "object" && TASKS_EXTENSION_ID in extensions;
}

interface ReportRow {
  report_id: string;
  started_by_user_id: string;
  year: number;
  end_year: number | null;
  status: "running" | "waiting_confirmation" | "waiting_approval" | "published" | "refused" | "cancelled" | "failed";
  refused_reason: string | null;
  progress_message: string | null;
  summary: unknown | null;
  created_at: string;
  updated_at: string;
}

const REPORT_COLUMNS =
  "report_id, started_by_user_id, year, end_year, status, refused_reason, progress_message, summary, created_at, updated_at";

async function findReport(caller: TenantContext, taskId: string): Promise<ReportRow | null> {
  const { rows } = await forTenant(caller, (client) =>
    client.query<ReportRow>(`SELECT ${REPORT_COLUMNS} FROM sales_reports WHERE org_id = $1 AND report_id = $2`, [
      caller.orgId,
      taskId,
    ]),
  );
  return rows[0] ?? null;
}

/** Base fields every task status shares, per the spec's Task schema. */
function baseTask(row: ReportRow, statusMessage?: string) {
  return {
    taskId: row.report_id,
    createdAt: new Date(row.created_at).toISOString(),
    lastUpdatedAt: new Date(row.updated_at).toISOString(),
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    ...(statusMessage ? { statusMessage } : {}),
  };
}

function reportResult(row: ReportRow) {
  return {
    reportId: row.report_id,
    year: row.year,
    endYear: row.end_year,
    status: row.status,
    refusedReason: row.refused_reason,
    summary: row.summary ?? null,
  };
}

/** Maps a sales_reports row to the Tasks extension's DetailedTask shape.
 * `waiting_approval` (an admin approving via the separate approve_report
 * tool, not the Tasks protocol) stays "working" with a statusMessage — only
 * the size-confirmation gate is a genuine "input_required", because only it
 * is answered by the task's own caller through tasks/update. */
function reportToTask(row: ReportRow): Record<string, unknown> {
  switch (row.status) {
    case "running":
    case "waiting_approval":
      return { status: "working", ...baseTask(row, row.progress_message ?? undefined) };
    case "waiting_confirmation":
      return {
        status: "input_required",
        ...baseTask(row, row.progress_message ?? undefined),
        inputRequests: {
          [CONFIRM_SIZE_KEY]: {
            method: "elicitation/create",
            params: {
              message: row.progress_message ?? "This report covers more than one year of orders. Continue?",
              requestedSchema: {
                type: "object",
                properties: {
                  confirm: { type: "boolean", title: "Generate this report anyway?" },
                },
                required: ["confirm"],
              },
              mode: "form",
            },
          },
        },
      };
    case "published":
      return {
        status: "completed",
        ...baseTask(row),
        result: {
          content: [{ type: "text", text: `Report ${row.report_id} (${row.year}-${row.end_year ?? row.year}) published.` }],
          structuredContent: reportResult(row),
        },
      };
    case "cancelled":
      return { status: "cancelled", ...baseTask(row, row.refused_reason ?? undefined) };
    case "refused":
    case "failed":
      return {
        status: "failed",
        ...baseTask(row),
        error: { code: -32000, message: row.refused_reason ?? "the report could not be published" },
      };
  }
}

export const TasksGetParams = z.object({ taskId: z.string() });
export const TasksCancelParams = z.object({ taskId: z.string() });
// `inputResponses` is NOT part of this schema even though the wire-level
// tasks/update request carries it: protocol revision 2026-07-28 reserves
// `inputResponses`/`requestState` as top-level params members on every
// client-initiated request (the "multi-round-trip retry" mechanism this
// SDK implements for tools/call, prompts/get and resources/read, and that
// tasks/update reuses for the input_required gate). The SDK's own request
// dispatch lifts those two keys OUT of `request.params` before any
// registered handler — custom-schema ones included — ever sees it, into
// `ctx.mcpReq.inputResponses`/`.requestState` instead. Declaring the field
// here would just validate against a value that's never actually present.
export const TasksUpdateParams = z.object({ taskId: z.string() });
const InputResponseShape = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});

/** 404-shaped error, deliberately identical whether the task doesn't exist
 * or belongs to another company (this step's practice question 3) — a
 * guessed task ID from another company must learn nothing. */
function taskNotFound(taskId: string): never {
  throw new TaskProtocolError(-32001, `404: no task ${taskId} found for your company.`);
}

export class TaskProtocolError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export async function handleTasksGet(params: z.infer<typeof TasksGetParams>): Promise<Record<string, unknown>> {
  const caller = getCaller();
  const row = await findReport(caller, params.taskId);
  if (!row) taskNotFound(params.taskId);
  return { ...reportToTask(row), resultType: "complete" };
}

export async function handleTasksCancel(params: z.infer<typeof TasksCancelParams>): Promise<Record<string, unknown>> {
  const caller = getCaller();
  const row = await findReport(caller, params.taskId);
  if (!row) taskNotFound(params.taskId);
  const terminalStatuses = new Set(["published", "refused", "cancelled", "failed"]);
  if (!terminalStatuses.has(row.status)) {
    // Cancellation is cooperative: terminate the Workflow run first, then
    // record the cancellation, so a get_report_status/tasks/get racing
    // this call never sees "cancelled" while the Workflow is still live
    // (practice question 4 — a cancelled task must actually stop the run,
    // not just look cancelled).
    try {
      const instance = await caller.env.SALES_REPORT_WORKFLOW.get(params.taskId);
      await instance.terminate();
    } catch {
      // Already finished or already terminated between the read above and
      // here — the DB write below still records the cancellation.
    }
    await forTenant(caller, (client) => cancelTaskReport(client, caller.orgId, params.taskId));
  }
  return { resultType: "complete" };
}

async function cancelTaskReport(client: Client, orgId: string, reportId: string): Promise<void> {
  await client.query(
    `UPDATE sales_reports SET status = 'cancelled', refused_reason = 'cancelled by the user', finished_at = now(), updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status NOT IN ('published', 'refused', 'cancelled', 'failed')`,
    [orgId, reportId],
  );
}

export async function handleTasksUpdate(
  params: z.infer<typeof TasksUpdateParams>,
  inputResponses: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>> {
  const caller = getCaller();
  const row = await findReport(caller, params.taskId);
  if (!row) taskNotFound(params.taskId);
  // Only the user who started the task may answer it — not merely anyone
  // in the same company (the build prompt's own wording: "the answer
  // comes from the same company and user who started the task"). Whether
  // that user is *still* a member of the company is already re-verified
  // live, on every request, before this handler ever runs (src/index.ts's
  // fetch() membership check) — so a user removed while the task waited
  // is refused at the door, before reaching here at all.
  if (row.started_by_user_id !== caller.userId) {
    throw new TaskProtocolError(-32002, "403: only the user who started this task can answer it.");
  }
  if (row.status !== "waiting_confirmation") {
    throw new TaskProtocolError(-32003, `409: task ${params.taskId} is not waiting for input.`);
  }
  const parsed = InputResponseShape.safeParse(inputResponses?.[CONFIRM_SIZE_KEY]);
  if (!parsed.success) {
    throw new TaskProtocolError(-32602, `Invalid params: missing an answer for "${CONFIRM_SIZE_KEY}".`);
  }
  const accept = parsed.data.action === "accept" && parsed.data.content?.confirm !== false;
  const instance = await caller.env.SALES_REPORT_WORKFLOW.get(params.taskId);
  await instance.sendEvent({ type: "report-size-confirmation", payload: { accept } });
  return { resultType: "complete" };
}
