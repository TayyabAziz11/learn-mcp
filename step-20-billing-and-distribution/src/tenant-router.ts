// The one place that turns a tenant context into the right database
// connection. Every tool calls forTenant() from here, never
// withTenantConnection() from ./db directly, and never knows whether its
// caller's company is on the shared tables or has its own dedicated
// database — that choice is made once, here, from the `tenants` table
// (db/migrations/0007_tenants_table.sql), which lives only in the shared
// ("control plane") database.
import type { Client } from "pg";
import { openDbClient, withTenantConnection } from "./db";
import type { TenantContext, TenantTier } from "./tenant";

interface TenantRow {
  tier: TenantTier;
  database_binding_name: string | null;
}

/**
 * Looks up a company's tier and (if enterprise) its dedicated database's
 * Hyperdrive binding name, by querying the shared database's `tenants`
 * table. Called once per request, before the tenant context is built —
 * this is the one query in this server that runs without app.tenant_id
 * set, because resolving the tier is what makes setting it possible
 * (see the no-RLS note in 0007_tenants_table.sql). The query still
 * parameterizes org_id and asks for exactly one row, so it can't return
 * another company's routing metadata even without RLS.
 *
 * A company with no row yet (its first request, before any migration or
 * admin action has classified it) defaults to "shared" — the safe,
 * low-isolation-by-default choice; only an explicit row ever grants a
 * dedicated database.
 */
export async function resolveTenantTier(
  env: Env,
  orgId: string,
): Promise<{ tier: TenantTier; databaseBindingName: string | null }> {
  const client = await openDbClient(env.HYPERDRIVE.connectionString);
  try {
    const { rows } = await client.query<TenantRow>(
      "SELECT tier, database_binding_name FROM tenants WHERE org_id = $1",
      [orgId],
    );
    const row = rows[0];
    if (!row) {
      return { tier: "shared" as const, databaseBindingName: null };
    }
    return { tier: row.tier, databaseBindingName: row.database_binding_name };
  } finally {
    await client.end();
  }
}

/** Returns this tenant's own database's connection string: the shared
 * Hyperdrive config for a "shared"-tier company, or the dedicated binding
 * named in the `tenants` table for an "enterprise"-tier one. Throws if an
 * enterprise company's named binding isn't configured on this Worker —
 * better a loud startup-shaped error than silently falling back to the
 * shared database for a company that was promised its own. */
function connectionStringFor(ctx: Pick<TenantContext, "env" | "tier" | "databaseBindingName">): string {
  if (ctx.tier === "shared") {
    return ctx.env.HYPERDRIVE.connectionString;
  }
  const bindingName = ctx.databaseBindingName;
  if (!bindingName) {
    throw new Error("Enterprise tenant has no database_binding_name set in the tenants table.");
  }
  const binding = (ctx.env as unknown as Record<string, { connectionString: string } | undefined>)[bindingName];
  if (!binding) {
    throw new Error(`Enterprise tenant's database binding "${bindingName}" is not configured on this Worker.`);
  }
  return binding.connectionString;
}

/**
 * The one path to the billing tables (db/migrations/0018_billing.sql).
 * Billing is control-plane data, like the tenants table, so it always lives
 * in the shared database, whatever the company's tier: the Stripe webhook
 * has to know where to look before it knows the company. Row-level
 * security still applies: app.tenant_id is set to `ctx.orgId` for the
 * transaction, exactly as forTenant does.
 */
export async function forBilling<T>(
  ctx: Pick<TenantContext, "env" | "orgId">,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  return withTenantConnection(ctx.env.HYPERDRIVE.connectionString, ctx.orgId, fn);
}

/**
 * The Stripe webhook's narrow lookup: which company does this Checkout
 * session or Stripe customer belong to? Like resolveTenantTier above, it
 * runs before any tenant is known, so it can't set app.tenant_id. It calls
 * the billing_org_for function (0018_billing.sql), which returns one
 * company ID for one Stripe ID this server recorded, or null. Never reads
 * metadata or anything else Stripe or a client sent.
 */
export async function lookupBillingOrg(
  env: Env,
  kind: "checkout_session" | "customer",
  stripeId: string,
): Promise<string | null> {
  const client = await openDbClient(env.HYPERDRIVE.connectionString);
  try {
    const { rows } = await client.query<{ org_id: string | null }>(
      "SELECT billing_org_for($1, $2) AS org_id",
      [kind, stripeId],
    );
    return rows[0]?.org_id ?? null;
  } finally {
    await client.end();
  }
}

/**
 * The one path every tool uses to touch a business table: resolves the
 * right database for this tenant context's tier, opens a connection,
 * sets app.tenant_id for row-level security, runs `fn`, and commits or
 * rolls back. Tool code never knows, and never needs to know, which tier
 * it got.
 */
export async function forTenant<T>(
  ctx: Pick<TenantContext, "env" | "orgId" | "tier" | "databaseBindingName">,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  return withTenantConnection(connectionStringFor(ctx), ctx.orgId, fn);
}
