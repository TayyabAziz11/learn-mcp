// Step 20: each company's usage this month, and a copy of its plan, in one
// Durable Object per company, named org:<orgId> (tenantCompanyObjectName).
//
// Why a Durable Object: it handles the requests it receives one at a time,
// so twenty tool calls that arrive at once are counted one after another
// and the twenty-first over the limit is refused, never let through on a
// stale count (book lesson 17.4). Workers KV couldn't promise that.
//
// Neon (company_plans) stays the source of truth for the plan. This object
// keeps a copy so the check on every call needs no database round trip:
// the Stripe webhook pushes every change here, and a copy older than
// PLAN_COPY_MAX_AGE_MS is refreshed from Neon anyway, in case a push was
// lost.
import { DurableObject } from "cloudflare:workers";
import type { CompanyPlan } from "./billing-queries";

/** What one tool call costs, per meter. Missing meters cost nothing. */
export interface UsageCost {
  calls?: number;
  aiCalls?: number;
  reports?: number;
  importRows?: number;
}

export type Meter = keyof UsageCost;

export type Usage = Required<UsageCost>;

export type ConsumeResult =
  | { ok: true; usage: Usage; plan: CompanyPlan; month: string }
  /** No plan copy yet, or it's too old: load it from Neon, setPlan, retry. */
  | { ok: false; reason: "no_plan" }
  | { ok: false; reason: "limit"; meter: Meter; used: number; limit: number; plan: CompanyPlan; month: string };

export interface UsageStatus {
  plan: CompanyPlan | null;
  usage: Usage;
  month: string;
}

const PLAN_COPY_MAX_AGE_MS = 10 * 60 * 1000;

/** The calendar month in UTC, "YYYY-MM". Usage resets when it changes. */
export function currentMonth(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function limitFor(plan: CompanyPlan, meter: Meter): number {
  switch (meter) {
    case "calls":
      return plan.limits.monthlyCalls;
    case "aiCalls":
      return plan.limits.monthlyAiCalls;
    case "reports":
      return plan.limits.monthlyReports;
    case "importRows":
      return plan.limits.monthlyImportRows;
  }
}

const METERS: Meter[] = ["calls", "aiCalls", "reports", "importRows"];
const EMPTY: Usage = { calls: 0, aiCalls: 0, reports: 0, importRows: 0 };

interface PlanCopy {
  plan: CompanyPlan;
  syncedAt: number;
}

export class CompanyUsage extends DurableObject<Env> {
  /**
   * Checks every meter of `cost` against the plan and, only if all of them
   * fit, adds them all. Either the whole cost is counted or none of it, so a
   * refused call never uses up anything.
   */
  async consume(cost: UsageCost): Promise<ConsumeResult> {
    const copy = await this.ctx.storage.get<PlanCopy>("plan");
    if (!copy || Date.now() - copy.syncedAt > PLAN_COPY_MAX_AGE_MS) {
      return { ok: false, reason: "no_plan" };
    }
    const month = currentMonth();
    const usage = await this.usageFor(month);
    for (const meter of METERS) {
      const add = cost[meter] ?? 0;
      if (add <= 0) continue;
      const limit = limitFor(copy.plan, meter);
      if (usage[meter] + add > limit) {
        return { ok: false, reason: "limit", meter, used: usage[meter], limit, plan: copy.plan, month };
      }
    }
    for (const meter of METERS) {
      usage[meter] += Math.max(0, cost[meter] ?? 0);
    }
    await this.ctx.storage.put(`usage:${month}`, usage);
    return { ok: true, usage, plan: copy.plan, month };
  }

  /** Stores a fresh copy of the company's plan, read from Neon by the
   * caller (the webhook after a change, or the gate when the copy is
   * missing or old). */
  async setPlan(plan: CompanyPlan): Promise<void> {
    await this.ctx.storage.put<PlanCopy>("plan", { plan, syncedAt: Date.now() });
  }

  /** This month's usage and the plan copy (null if missing or old), for
   * get_my_plan. Counts nothing. */
  async status(): Promise<UsageStatus> {
    const copy = await this.ctx.storage.get<PlanCopy>("plan");
    const fresh = copy && Date.now() - copy.syncedAt <= PLAN_COPY_MAX_AGE_MS ? copy.plan : null;
    const month = currentMonth();
    return { plan: fresh, usage: await this.usageFor(month), month };
  }

  /** This month's counters. Counters from an earlier month are deleted the
   * first time this month is read, so storage never grows. */
  private async usageFor(month: string): Promise<Usage> {
    const key = `usage:${month}`;
    const existing = await this.ctx.storage.get<Usage>(key);
    if (existing) return { ...EMPTY, ...existing };
    const old = await this.ctx.storage.list({ prefix: "usage:" });
    if (old.size > 0) await this.ctx.storage.delete([...old.keys()]);
    return { ...EMPTY };
  }
}
