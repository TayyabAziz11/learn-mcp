// The plan check on every tool call (book lessons 17.9 and 20.15): the
// server decides, never the model, a skill or a widget. This is the only
// module that charges a company's usage (ARCHITECTURE.md).
//
// gateToolCall runs in src/index.ts's fetch handler before the MCP handler
// sees the request, so every tool, including one added later and every
// call a widget makes with callServerTool, goes through it. chargeWork is
// for the two kinds of work a tool may first confirm (reports and imported
// rows), charged when the work actually starts.
import { exports } from "cloudflare:workers";
import { canceledAt, getCompanyPlan, type CompanyPlan } from "../billing-queries";
import { currentMonth, limitFor, type ConsumeResult, type Meter, type Usage, type UsageCost } from "../company-usage";
import { tenantCompanyObjectName, type TenantContext } from "../tenant";
import { forBilling } from "../tenant-router";
import { billingPageUrl } from "./checkout";
import { costOfToolCall, METER_LABELS } from "./meters";

type Caller = Pick<TenantContext, "env" | "orgId">;

function usageObject(caller: Pick<TenantContext, "orgId">) {
  return exports.CompanyUsage.getByName(tenantCompanyObjectName(caller));
}

/** Reads the company's plan from Neon (the source of truth) and stores a
 * fresh copy in its usage object. Called by the webhook after every plan
 * change, and by the gate when the copy is missing or old. */
export async function syncPlanCopy(caller: Caller): Promise<CompanyPlan> {
  const plan = await forBilling(caller, (client) => getCompanyPlan(client, caller.orgId));
  await usageObject(caller).setPlan(plan);
  return plan;
}

async function consume(caller: Caller, cost: UsageCost): Promise<ConsumeResult> {
  const first = await usageObject(caller).consume(cost);
  if (first.ok || first.reason !== "no_plan") return first;
  await syncPlanCopy(caller);
  return usageObject(caller).consume(cost);
}

/** The first day of next month (UTC), when this month's usage resets. */
export function resetsOn(month = currentMonth()): string {
  const [year, monthNumber] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 10);
}

export interface LimitReached {
  limitReached: Meter;
  used: number;
  limit: number;
  plan: string;
  resetsOn: string;
  upgradeUrl: string;
}

/** The tool error for a reached limit: what ran out, when it resets, and
 * the one link that fixes it (book lesson 17.9: an error always says the
 * next step). Recoverable: nothing ran and nothing was charged. */
function limitResult(caller: Caller, refused: Extract<ConsumeResult, { reason: "limit" }>) {
  const details: LimitReached = {
    limitReached: refused.meter,
    used: refused.used,
    limit: refused.limit,
    plan: refused.plan.name,
    resetsOn: resetsOn(refused.month),
    upgradeUrl: billingPageUrl(caller.env),
  };
  const label = METER_LABELS[refused.meter];
  const text =
    `Plan limit reached: your company has used ${refused.used} of the ${refused.limit} ${label} ` +
    `in its ${refused.plan.name} plan this month, so this didn't run and nothing was charged. ` +
    `It resets on ${details.resetsOn}. A company admin can upgrade at ${details.upgradeUrl} ` +
    `(it opens outside the chat), or ask you to call upgrade_plan.`;
  return { content: [{ type: "text" as const, text }], structuredContent: details, isError: true as const };
}

interface ToolCallRequest {
  id: string | number | null;
  name: string;
}

function readToolCall(body: string): ToolCallRequest | "batch" | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    return parsed.some((m) => (m as { method?: unknown })?.method === "tools/call") ? "batch" : null;
  }
  const message = parsed as { method?: unknown; id?: unknown; params?: { name?: unknown } };
  if (message?.method !== "tools/call" || typeof message.params?.name !== "string") return null;
  const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
  return { id, name: message.params.name };
}

function jsonRpc(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/**
 * Charges one tools/call against the caller's company before the tool
 * runs. Returns null to let the call through, or the response to send
 * instead: a normal JSON-RPC result whose tool result has isError set (not
 * an HTTP 403), so the model reads the message and can pass on the link.
 * Anything that isn't a tools/call (tools/list, resources/read, ...) is
 * never charged.
 */
export async function gateToolCall(caller: Caller, requestBody: string): Promise<Response | null> {
  const call = readToolCall(requestBody);
  if (call === null) return null;
  if (call === "batch") {
    // The 2026-07-28 spec has no JSON-RPC batches. Refusing them here also
    // means no call can slip past the charge inside one.
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batched tool calls aren't supported." } }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }
  const cost = costOfToolCall(call.name);
  if (Object.keys(cost).length === 0) return null;
  const result = await consume(caller, cost);
  if (result.ok) return null;
  if (result.reason === "no_plan") {
    // syncPlanCopy just stored a copy, so this can't normally happen; fail
    // closed rather than let an uncharged call through.
    return jsonRpc({ jsonrpc: "2.0", id: call.id, result: PLAN_UNAVAILABLE });
  }
  return jsonRpc({ jsonrpc: "2.0", id: call.id, result: limitResult(caller, result) });
}

const PLAN_UNAVAILABLE = {
  content: [{ type: "text" as const, text: "Your company's plan couldn't be checked just now. Try again in a moment." }],
  isError: true as const,
};

/** Charges a report or imported rows when the work starts. Returns null if
 * it fits the plan, or the tool error to return instead. */
export async function chargeWork(caller: Caller, cost: Pick<UsageCost, "reports" | "importRows">) {
  const result = await consume(caller, cost);
  if (result.ok) return null;
  if (result.reason === "no_plan") return PLAN_UNAVAILABLE;
  return limitResult(caller, result);
}

/**
 * The run-time plan check for queued work (an import batch, a report about
 * to publish), next to the membership re-check: if the company canceled its
 * subscription after the work started, the work was charged on a plan the
 * company no longer has, so it stops. Returns the reason to record, or
 * null to carry on. Reads Neon, never the usage object's copy, because this
 * is a consequential write.
 */
export async function planRefusalForWork(caller: Caller, startedAt: Date): Promise<string | null> {
  const canceled = await forBilling(caller, (client) => canceledAt(client, caller.orgId));
  if (canceled && canceled > startedAt) {
    return "refused: the company canceled its plan after this work started";
  }
  return null;
}

export interface PlanAndUsage {
  plan: CompanyPlan;
  usage: Usage;
  month: string;
}

/** The plan and this month's usage, without charging anything. */
export async function planAndUsage(caller: Caller): Promise<PlanAndUsage> {
  const status = await usageObject(caller).status();
  const plan = status.plan ?? (await syncPlanCopy(caller));
  return { plan, usage: status.usage, month: status.month };
}

/**
 * Before work that uses a large share of a monthly limit (20% or more), the
 * tool asks the user first. Returns the message to confirm, or null when
 * the work is small enough to just do. A cost that doesn't fit at all isn't
 * asked about: chargeWork refuses it with the limit message instead.
 */
export async function largeCostMessage(caller: Caller, meter: "reports" | "importRows", amount: number): Promise<string | null> {
  const { plan, usage, month } = await planAndUsage(caller);
  const limit = limitFor(plan, meter);
  if (amount / limit < 0.2 || usage[meter] + amount > limit) return null;
  const label = METER_LABELS[meter];
  return (
    `This uses ${amount} of your ${plan.name} plan's ${limit} ${label} this month ` +
    `(${usage[meter]} used so far, resets on ${resetsOn(month)}).`
  );
}
