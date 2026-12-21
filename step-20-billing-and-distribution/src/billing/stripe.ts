// The only module that reads STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET
// (ARCHITECTURE.md). Everything Stripe does for this server goes through
// the four functions below, so the rest of the code never handles a key and
// never builds a Stripe request by hand.
//
// Payment itself never touches this server or the chat: the browser goes
// to Stripe's own Checkout page, and Stripe tells the server what happened
// through a signed webhook (book lesson 17.9).
import Stripe from "stripe";

/** A Stripe client on the Workers runtime: fetch for HTTP (there is no
 * Node http module to use). Created per call, never at module scope,
 * because the key comes from this request's env. */
function stripeFor(env: Env): Stripe {
  return new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() });
}

/** Creates the Stripe customer that stands for one company. Only the
 * company's ID goes to Stripe, never a person's name or email: the
 * customer's email is the one they type on Stripe's own page. The
 * idempotency key makes a retried request return the same customer instead
 * of creating a second one. */
export async function createCompanyCustomer(env: Env, orgId: string): Promise<string> {
  const customer = await stripeFor(env).customers.create(
    { metadata: { org_id: orgId }, description: "Stockroom company" },
    { idempotencyKey: `customer:${orgId}` },
  );
  return customer.id;
}

/**
 * Creates a Stripe Checkout session for a subscription to the plan whose
 * price has `lookupKey` (scripts/stripe-setup.ts creates them), for an
 * existing customer. Returns the session ID, which the caller records
 * against the company before anyone sees the URL, and the URL itself.
 */
export async function createSubscriptionCheckout(
  env: Env,
  args: { customerId: string; lookupKey: string; returnUrl: string },
): Promise<{ id: string; url: string }> {
  const stripe = stripeFor(env);
  const prices = await stripe.prices.list({ lookup_keys: [args.lookupKey], active: true, limit: 1 });
  const price = prices.data[0];
  if (!price) {
    throw new Error(`No active Stripe price has the lookup key "${args.lookupKey}". Run scripts/stripe-setup.ts.`);
  }
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: args.customerId,
    line_items: [{ price: price.id, quantity: 1 }],
    success_url: `${args.returnUrl}?checkout=success`,
    cancel_url: `${args.returnUrl}?checkout=canceled`,
  });
  if (!session.url) {
    throw new Error("Stripe returned a Checkout session without a URL.");
  }
  return { id: session.id, url: session.url };
}

/** Whether the customer already has a subscription that is still billing
 * (active, trialing, or with a payment being retried). Asked of Stripe, not
 * of Neon: Neon learns about a payment only when its webhook arrives, so
 * just after a checkout, or while webhooks fail, it still says Free. */
export async function hasLiveSubscription(env: Env, customerId: string): Promise<boolean> {
  const subscriptions = await stripeFor(env).subscriptions.list({ customer: customerId, status: "all", limit: 20 });
  return subscriptions.data.some((s) => ["active", "trialing", "past_due", "unpaid"].includes(s.status));
}

/** A Stripe customer portal session, where an admin can change card
 * details or cancel. The portal's settings are saved once in Stripe's
 * dashboard (test mode: Settings > Billing > Customer portal). */
export async function createPortalSession(env: Env, args: { customerId: string; returnUrl: string }): Promise<string> {
  const session = await stripeFor(env).billingPortal.sessions.create({
    customer: args.customerId,
    return_url: args.returnUrl,
  });
  return session.url;
}

/** Checks the Stripe-Signature header against the raw body with the
 * endpoint's signing secret, and returns the parsed event only if it
 * matches (and isn't older than Stripe's default 5-minute tolerance).
 * Throws otherwise. The Web Crypto provider is the one that works on
 * Workers. */
export async function verifyStripeEvent(env: Env, rawBody: string, signature: string): Promise<Stripe.Event> {
  return stripeFor(env).webhooks.constructEventAsync(
    rawBody,
    signature,
    env.STRIPE_WEBHOOK_SECRET,
    undefined,
    Stripe.createSubtleCryptoProvider(),
  );
}
