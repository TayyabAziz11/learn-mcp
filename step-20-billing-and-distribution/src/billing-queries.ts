// The billing data layer: plain functions over an already-scoped client
// (from forBilling in src/tenant-router.ts, with app.tenant_id set), like
// src/sales-queries.ts. No tenancy decisions, no Stripe calls and no MCP
// here. Every org_id filter below is also enforced by row-level security,
// so a wrong org_id returns nothing rather than another company's row.
import type { Client } from "pg";

export type PlanId = "free" | "pro" | "team";
export type PlanStatus = "active" | "past_due" | "canceled";

export interface PlanLimits {
  monthlyCalls: number;
  monthlyAiCalls: number;
  monthlyReports: number;
  monthlyImportRows: number;
  maxMembers: number;
}

export interface Plan {
  planId: PlanId;
  name: string;
  priceCents: number;
  stripeLookupKey: string | null;
  limits: PlanLimits;
}

export interface CompanyPlan extends Plan {
  status: PlanStatus;
  stripeCustomerId: string | null;
}

interface PlanRow {
  plan_id: PlanId;
  name: string;
  price_cents: number;
  monthly_calls: number;
  monthly_ai_calls: number;
  monthly_reports: number;
  monthly_import_rows: number;
  max_members: number;
  stripe_lookup_key: string | null;
}

function toPlan(row: PlanRow): Plan {
  return {
    planId: row.plan_id,
    name: row.name,
    priceCents: row.price_cents,
    stripeLookupKey: row.stripe_lookup_key,
    limits: {
      monthlyCalls: row.monthly_calls,
      monthlyAiCalls: row.monthly_ai_calls,
      monthlyReports: row.monthly_reports,
      monthlyImportRows: row.monthly_import_rows,
      maxMembers: row.max_members,
    },
  };
}

export async function listPlans(client: Client): Promise<Plan[]> {
  const { rows } = await client.query<PlanRow>("SELECT * FROM plans ORDER BY price_cents");
  return rows.map(toPlan);
}

/** The company's current plan. A company with no company_plans row (it has
 * never started a checkout) is on Free and active. A canceled subscription
 * is stored as plan "free" by the webhook, so no special case here. */
export async function getCompanyPlan(client: Client, orgId: string): Promise<CompanyPlan> {
  const { rows } = await client.query<PlanRow & { status: PlanStatus | null; stripe_customer_id: string | null }>(
    `SELECT p.*, cp.status, cp.stripe_customer_id
       FROM plans p
       LEFT JOIN company_plans cp ON cp.org_id = $1
      WHERE p.plan_id = COALESCE(cp.plan_id, 'free')`,
    [orgId],
  );
  const row = rows[0];
  if (!row) throw new Error("The plans table has no Free plan. Run the billing migration.");
  return { ...toPlan(row), status: row.status ?? "active", stripeCustomerId: row.stripe_customer_id };
}

/** When the company's subscription was canceled, or null if it isn't
 * canceled. Background work started before this time was charged on a
 * plan the company no longer has, so it stops at its run-time check. */
export async function canceledAt(client: Client, orgId: string): Promise<Date | null> {
  const { rows } = await client.query<{ last_event_at: Date | null }>(
    "SELECT last_event_at FROM company_plans WHERE org_id = $1 AND status = 'canceled'",
    [orgId],
  );
  return rows[0]?.last_event_at ?? null;
}

/** The Stripe subscription the company's plan comes from, or null if none
 * is recorded yet. A customer can end up with more than one subscription
 * (a second checkout, or one made in Stripe's dashboard), and only events
 * about this one may change the plan. */
export async function trackedSubscriptionId(client: Client, orgId: string): Promise<string | null> {
  const { rows } = await client.query<{ stripe_subscription_id: string | null }>(
    "SELECT stripe_subscription_id FROM company_plans WHERE org_id = $1",
    [orgId],
  );
  return rows[0]?.stripe_subscription_id ?? null;
}

/** Stores the company's Stripe customer, only if it has none yet, and
 * returns whichever customer the company ends up with. Two admins clicking
 * Upgrade at once can each create a Stripe customer; only the first one
 * stored is ever used. Also records the customer in stripe_routes, so the
 * webhook can find the company from it. */
export async function setStripeCustomer(client: Client, orgId: string, customerId: string): Promise<string> {
  await client.query(
    `INSERT INTO company_plans (org_id, stripe_customer_id) VALUES ($1, $2)
     ON CONFLICT (org_id) DO UPDATE
       SET stripe_customer_id = EXCLUDED.stripe_customer_id, updated_at = now()
       WHERE company_plans.stripe_customer_id IS NULL`,
    [orgId, customerId],
  );
  const { rows } = await client.query<{ stripe_customer_id: string }>(
    "SELECT stripe_customer_id FROM company_plans WHERE org_id = $1",
    [orgId],
  );
  const stored = rows[0]?.stripe_customer_id ?? customerId;
  await client.query("SELECT billing_record_route('customer', $1)", [stored]);
  return stored;
}

/** Records a Checkout session against the company (the current tenant)
 * before the browser ever goes to Stripe. When the webhook says the session
 * completed, this row is what says which company paid, and for which plan. */
export async function recordCheckoutSession(
  client: Client,
  args: { orgId: string; sessionId: string; planId: Exclude<PlanId, "free">; createdBy: string },
): Promise<void> {
  await client.query(
    "INSERT INTO checkout_sessions (session_id, org_id, plan_id, created_by) VALUES ($1, $2, $3, $4)",
    [args.sessionId, args.orgId, args.planId, args.createdBy],
  );
  await client.query("SELECT billing_record_route('checkout_session', $1)", [args.sessionId]);
}

/** The plan the company chose when the server created this session. */
export async function checkoutSessionPlan(client: Client, orgId: string, sessionId: string): Promise<PlanId | null> {
  const { rows } = await client.query<{ plan_id: PlanId }>(
    "SELECT plan_id FROM checkout_sessions WHERE org_id = $1 AND session_id = $2",
    [orgId, sessionId],
  );
  return rows[0]?.plan_id ?? null;
}

export async function markCheckoutCompleted(client: Client, orgId: string, sessionId: string): Promise<void> {
  await client.query(
    "UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1 AND session_id = $2 AND completed_at IS NULL",
    [orgId, sessionId],
  );
}

export async function planIdForLookupKey(client: Client, lookupKey: string): Promise<PlanId | null> {
  const { rows } = await client.query<{ plan_id: PlanId }>(
    "SELECT plan_id FROM plans WHERE stripe_lookup_key = $1",
    [lookupKey],
  );
  return rows[0]?.plan_id ?? null;
}

/** Records a Stripe event ID. Returns false if it was already recorded:
 * Stripe delivers at least once, so the same event can arrive twice. Run in
 * the same transaction as the plan change, so a failed change also forgets
 * the event and Stripe's retry applies it. */
export async function claimStripeEvent(client: Client, eventId: string, eventType: string): Promise<boolean> {
  const { rowCount } = await client.query(
    "INSERT INTO stripe_events (event_id, event_type) VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING",
    [eventId, eventType],
  );
  return rowCount === 1;
}

/**
 * Applies a plan change from a Stripe event, unless a newer event has
 * already been applied: `eventCreatedAt` is the event's own `created` time,
 * and an event older than last_event_at changes nothing. Returns whether it
 * applied. Events created in the same second both apply; each one carries
 * the subscription's state at that moment, so the order between them
 * doesn't lose anything that matters.
 */
export async function applyPlanChange(
  client: Client,
  args: {
    orgId: string;
    planId: PlanId;
    status: PlanStatus;
    subscriptionId: string | null;
    eventCreatedAt: Date;
  },
): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO company_plans (org_id, plan_id, status, stripe_subscription_id, last_event_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id) DO UPDATE
       SET plan_id = EXCLUDED.plan_id,
           status = EXCLUDED.status,
           stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, company_plans.stripe_subscription_id),
           last_event_at = EXCLUDED.last_event_at,
           updated_at = now()
       WHERE company_plans.last_event_at IS NULL OR company_plans.last_event_at <= EXCLUDED.last_event_at`,
    [args.orgId, args.planId, args.status, args.subscriptionId, args.eventCreatedAt],
  );
  return rowCount === 1;
}

/** An audit row for a billing change made with no person behind it: the
 * webhook runs as the service identity service:stripe-webhook (AGENTS.md,
 * "Authority at run time"), and the audit log says so. */
export async function recordBillingAudit(client: Client, orgId: string, eventType: string, applied: boolean): Promise<void> {
  await client.query(
    "INSERT INTO audit_log (org_id, user_id, tool_name, result) VALUES ($1, 'service:stripe-webhook', $2, $3)",
    [orgId, `stripe:${eventType}`, applied ? "ok" : "unknown"],
  );
}
