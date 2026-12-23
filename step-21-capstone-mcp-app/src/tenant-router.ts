// The one place that turns a tenant context into a database connection.
// Every tool calls forTenant() from here, never withTenantConnection() from
// ./db directly. Stockroom Inventory keeps every company in the shared
// tables under row-level security (no dedicated-database tier: see NOTES.md,
// "Extras left out"), so this module is small; it stays a module of its own
// so a dedicated tier can be added here later without touching any tool.
import type { Client } from "pg";
import { withTenantConnection } from "./db";
import type { TenantContext } from "./tenant";

/**
 * The one path every tool uses to touch a business table: opens a
 * connection through Hyperdrive as app_user, sets app.tenant_id for
 * row-level security, runs `fn`, and commits or rolls back.
 */
export async function forTenant<T>(
  ctx: Pick<TenantContext, "env" | "orgId">,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  return withTenantConnection(ctx.env.HYPERDRIVE.connectionString, ctx.orgId, fn);
}
