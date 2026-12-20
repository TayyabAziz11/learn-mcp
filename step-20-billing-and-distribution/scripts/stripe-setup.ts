// Creates Stockroom's Stripe products, prices and (optionally) a webhook
// endpoint, in TEST MODE only. Safe to run again: it looks each one up
// first and only creates what's missing.
//
//   npm run stripe:setup                    products and prices
//   npm run stripe:setup -- --webhook <url> also the webhook endpoint for <url>
//
// Prices are found later by their lookup_key (stockroom_pro_monthly,
// stockroom_team_monthly, stored in the plans table by
// db/migrations/0018_billing.sql), so no Stripe price ID ever goes into the
// code or config. Reads STRIPE_SECRET_KEY from .dev.vars and never prints
// it, or the webhook's signing secret: reveal that in Stripe's dashboard
// and paste it into `cf workers secrets update STRIPE_WEBHOOK_SECRET`
// yourself.
import Stripe from "stripe";

const PLANS = [
  { lookupKey: "stockroom_pro_monthly", name: "Stockroom Pro", cents: 2900 },
  { lookupKey: "stockroom_team_monthly", name: "Stockroom Team", cents: 9900 },
];

// The only events src/billing/webhook.ts acts on.
const WEBHOOK_EVENTS: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = [
  "checkout.session.completed",
  "customer.subscription.updated",
  "customer.subscription.deleted",
];

async function main() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Set STRIPE_SECRET_KEY in .dev.vars first.");
  if (!key.startsWith("sk_test_")) {
    throw new Error("This script only runs with a test-mode key (sk_test_...). It never touches live mode.");
  }
  const stripe = new Stripe(key);

  for (const plan of PLANS) {
    const existing = await stripe.prices.list({ lookup_keys: [plan.lookupKey], limit: 1 });
    if (existing.data[0]) {
      console.log(`${plan.name}: price already exists (${plan.lookupKey}).`);
      continue;
    }
    const product = await stripe.products.create({ name: plan.name });
    await stripe.prices.create({
      product: product.id,
      currency: "usd",
      unit_amount: plan.cents,
      recurring: { interval: "month" },
      lookup_key: plan.lookupKey,
    });
    console.log(`${plan.name}: created product and $${plan.cents / 100}/month price (${plan.lookupKey}).`);
  }

  const flag = process.argv.indexOf("--webhook");
  if (flag !== -1) {
    const url = process.argv[flag + 1];
    if (!url?.startsWith("https://")) throw new Error("Give the webhook URL after --webhook, starting with https://.");
    const endpoints = await stripe.webhookEndpoints.list({ limit: 100 });
    const found = endpoints.data.find((endpoint) => endpoint.url === url);
    if (found) {
      console.log(`Webhook endpoint for ${url} already exists (${found.id}).`);
    } else {
      const created = await stripe.webhookEndpoints.create({
        url,
        enabled_events: WEBHOOK_EVENTS,
        description: "Stockroom plan changes",
      });
      console.log(`Created webhook endpoint ${created.id} for ${url}.`);
    }
    console.log(
      "Reveal its signing secret in Stripe's dashboard (Developers > Webhooks > this endpoint) and set it with cf workers secrets update STRIPE_WEBHOOK_SECRET.",
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
