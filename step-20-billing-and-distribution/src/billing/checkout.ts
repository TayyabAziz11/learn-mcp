// Starting a checkout for one company. Shared by the /billing page and
// (build prompt 4) the upgrade_plan tool, so both make the same checks in
// the same order. The caller has already verified who is asking; this
// module re-checks that they are an admin of the company right now.
import { getCompanyPlan, listPlans, recordCheckoutSession, setStripeCustomer, type PlanId } from "../billing-queries";
import { forBilling } from "../tenant-router";
import { createCompanyCustomer, createPortalSession, createSubscriptionCheckout } from "./stripe";

export type PaidPlanId = Exclude<PlanId, "free">;

export type CheckoutResult =
  | { ok: true; url: string }
  | { ok: false; reason: string };

/** The page users come back to from Stripe, and the link limit messages
 * point to. Built from BETTER_AUTH_URL, the Worker's own public URL. */
export function billingPageUrl(env: Env): string {
  return new URL("/billing", env.BETTER_AUTH_URL).toString();
}

/** Only an admin of the company may buy for it. Read live from D1 (Better
 * Auth's member table), never from a token or the page, so a removal or
 * demotion counts at once. */
export async function isCompanyAdmin(env: Env, userId: string, orgId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row?.role === "admin";
}

/**
 * Creates a Stripe Checkout session for `planId`, for the company `orgId`,
 * started by `userId`. Order matters:
 * 1. refuse anyone who isn't an admin of that company now;
 * 2. make sure the company has its own Stripe customer, recorded against it;
 * 3. create the session for that customer;
 * 4. record the session ID against the company before returning its URL,
 *    so the webhook can only ever credit this company for it.
 */
export async function startCheckout(
  env: Env,
  args: { orgId: string; userId: string; planId: PaidPlanId },
): Promise<CheckoutResult> {
  if (!(await isCompanyAdmin(env, args.userId, args.orgId))) {
    return { ok: false, reason: "Only an admin of this company can change its plan." };
  }
  const ctx = { env, orgId: args.orgId };
  const { current, wanted } = await forBilling(ctx, async (client) => ({
    current: await getCompanyPlan(client, args.orgId),
    wanted: (await listPlans(client)).find((plan) => plan.planId === args.planId),
  }));
  if (!wanted?.stripeLookupKey) {
    return { ok: false, reason: `There is no paid plan called "${args.planId}".` };
  }
  if (current.planId === args.planId && current.status !== "canceled") {
    return { ok: false, reason: `This company is already on the ${current.name} plan.` };
  }
  let customerId = current.stripeCustomerId;
  if (!customerId) {
    const created = await createCompanyCustomer(env, args.orgId);
    customerId = await forBilling(ctx, (client) => setStripeCustomer(client, args.orgId, created));
  }
  const session = await createSubscriptionCheckout(env, {
    customerId,
    lookupKey: wanted.stripeLookupKey,
    returnUrl: billingPageUrl(env),
  });
  await forBilling(ctx, (client) =>
    recordCheckoutSession(client, {
      orgId: args.orgId,
      sessionId: session.id,
      planId: args.planId,
      createdBy: args.userId,
    }),
  );
  return { ok: true, url: session.url };
}

/** Stripe's customer portal for a company that already pays, where an
 * admin can update the card or cancel. Same admin check as checkout. */
export async function startPortal(env: Env, args: { orgId: string; userId: string }): Promise<CheckoutResult> {
  if (!(await isCompanyAdmin(env, args.userId, args.orgId))) {
    return { ok: false, reason: "Only an admin of this company can manage its plan." };
  }
  const current = await forBilling({ env, orgId: args.orgId }, (client) => getCompanyPlan(client, args.orgId));
  if (!current.stripeCustomerId) {
    return { ok: false, reason: "This company has no paid plan to manage yet." };
  }
  const url = await createPortalSession(env, { customerId: current.stripeCustomerId, returnUrl: billingPageUrl(env) });
  return { ok: true, url };
}
