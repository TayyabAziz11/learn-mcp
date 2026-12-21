// POST /stripe/webhook: the only way a company's plan ever changes.
//
// Rules this handler keeps (build prompt 3):
// - It trusts nothing until Stripe's signature over the raw body checks out.
// - It finds the company only from what this server recorded itself: the
//   Checkout session it created for a signed-in admin, or the Stripe
//   customer it created for the company. Never from metadata,
//   client_reference_id or anything else in the event a sender could set.
// - It processes each event once (stripe_events) and ignores an event older
//   than the last change it applied (company_plans.last_event_at).
// - A subscription event changes the plan only if it's about the
//   subscription the plan comes from (company_plans.stripe_subscription_id).
// - It runs with no person behind it, as service:stripe-webhook, and every
//   change is written to the audit log.
import type Stripe from "stripe";
import {
  applyPlanChange,
  checkoutSessionPlan,
  claimStripeEvent,
  markCheckoutCompleted,
  planIdForLookupKey,
  recordBillingAudit,
  trackedSubscriptionId,
  type PlanId,
  type PlanStatus,
} from "../billing-queries";
import { forBilling, lookupBillingOrg } from "../tenant-router";
import { verifyStripeEvent } from "./stripe";
import { syncPlanCopy } from "./usage";

/** What one event asks for, once the company is known. */
interface PlanChange {
  orgId: string;
  planId: PlanId;
  status: PlanStatus;
  subscriptionId: string | null;
  checkoutSessionId?: string;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function idOf(value: string | { id: string } | null): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

/** Maps a subscription's Stripe status to this server's plan status, or
 * null when the event should change nothing yet ("incomplete": the first
 * payment hasn't gone through, and checkout.session.completed covers it). */
function statusFor(stripeStatus: Stripe.Subscription.Status): { status: PlanStatus; keepsPlan: boolean } | null {
  switch (stripeStatus) {
    case "active":
    case "trialing":
      return { status: "active", keepsPlan: true };
    // Payment failed: keep the paid limits while Stripe retries the card,
    // and show the status, until Stripe cancels the subscription.
    case "past_due":
    case "unpaid":
      return { status: "past_due", keepsPlan: true };
    case "canceled":
    case "incomplete_expired":
    case "paused":
      return { status: "canceled", keepsPlan: false };
    // "incomplete", and any status a newer Stripe API version adds: change
    // nothing rather than guess.
    default:
      return null;
  }
}

export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return json(405, { error: "Use POST." });
  }
  const signature = request.headers.get("Stripe-Signature");
  if (!signature) {
    return json(400, { error: "Missing Stripe-Signature header." });
  }
  // The signature covers the exact bytes Stripe sent, so read the raw text
  // and never re-serialize parsed JSON before checking it.
  const rawBody = await request.text();
  let event: Stripe.Event;
  try {
    event = await verifyStripeEvent(env, rawBody, signature);
  } catch {
    return json(400, { error: "Invalid Stripe signature." });
  }

  const change = await planChangeFor(env, event);
  if (!change) {
    // Not an event this server acts on, or not one of this server's
    // sessions or customers. 200, so Stripe doesn't keep retrying it.
    return json(200, { received: true, applied: false });
  }

  const applied = await forBilling({ env, orgId: change.orgId }, async (client) => {
    const firstTime = await claimStripeEvent(client, event.id, event.type);
    if (!firstTime) return false;
    if (!change.checkoutSessionId) {
      // A subscription event changes the plan only if it's about the
      // subscription the plan comes from. Otherwise canceling a second,
      // stray subscription would drop a company that still pays to Free.
      const tracked = await trackedSubscriptionId(client, change.orgId);
      if (tracked && tracked !== change.subscriptionId) {
        await recordBillingAudit(client, change.orgId, event.type, false);
        return false;
      }
    }
    let planId = change.planId;
    if (change.checkoutSessionId) {
      // The plan the admin chose when this server created the session,
      // recorded against their company: the source of truth for what was
      // bought, not anything in the event.
      const chosen = await checkoutSessionPlan(client, change.orgId, change.checkoutSessionId);
      if (!chosen) return false;
      planId = chosen;
    }
    const didApply = await applyPlanChange(client, {
      orgId: change.orgId,
      planId,
      status: change.status,
      subscriptionId: change.subscriptionId,
      eventCreatedAt: new Date(event.created * 1000),
    });
    if (change.checkoutSessionId) {
      await markCheckoutCompleted(client, change.orgId, change.checkoutSessionId);
    }
    await recordBillingAudit(client, change.orgId, event.type, didApply);
    return didApply;
  });

  // Copy the plan, as Neon now has it, into the company's usage object, so
  // the next tool call is checked against it. Done for a repeated event
  // too: if this copy failed last time, Stripe's retry repairs it. If it
  // fails now, a 500 makes Stripe retry (and the copy expires within ten
  // minutes anyway).
  try {
    await syncPlanCopy({ env, orgId: change.orgId });
  } catch (err) {
    console.error(`stripe webhook: plan copy for org ${change.orgId} failed:`, err);
    return json(500, { error: "Plan saved, but its copy wasn't updated. Retry." });
  }

  return json(200, { received: true, applied });
}

/** Works out which company an event is about, and what it asks for, from
 * this server's own records only. Returns null for anything to ignore. */
async function planChangeFor(env: Env, event: Stripe.Event): Promise<PlanChange | null> {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      if (session.mode !== "subscription" || session.payment_status === "unpaid") return null;
      const orgId = await lookupBillingOrg(env, "checkout_session", session.id);
      if (!orgId) return null;
      // The session's customer must be the one this server created for that
      // same company. A session recorded for A can't move B's plan.
      const customerId = idOf(session.customer);
      if (!customerId || (await lookupBillingOrg(env, "customer", customerId)) !== orgId) return null;
      return {
        orgId,
        planId: "free", // replaced by the session's recorded plan in the transaction
        status: "active",
        subscriptionId: idOf(session.subscription),
        checkoutSessionId: session.id,
      };
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const subscription = event.data.object;
      const customerId = idOf(subscription.customer);
      if (!customerId) return null;
      const orgId = await lookupBillingOrg(env, "customer", customerId);
      if (!orgId) return null;
      if (event.type === "customer.subscription.deleted") {
        return { orgId, planId: "free", status: "canceled", subscriptionId: subscription.id };
      }
      const mapped = statusFor(subscription.status);
      if (!mapped) return null;
      if (!mapped.keepsPlan) {
        return { orgId, planId: "free", status: mapped.status, subscriptionId: subscription.id };
      }
      const lookupKey = subscription.items.data[0]?.price.lookup_key;
      if (!lookupKey) return null;
      const planId = await forBilling({ env, orgId }, (client) => planIdForLookupKey(client, lookupKey));
      if (!planId) return null;
      return { orgId, planId, status: mapped.status, subscriptionId: subscription.id };
    }
    default:
      return null;
  }
}
