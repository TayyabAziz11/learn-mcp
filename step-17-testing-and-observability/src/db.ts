// A fresh node-postgres (pg) Client per call, never a module-level pool —
// same reasoning as the factory-per-request pattern from step 1: nothing
// request-specific (and a live database connection is exactly that) can
// live at module scope on a stateless Worker. Hyperdrive pools and caches
// connections at the edge; the Worker side still opens and closes a
// lightweight connection per request, against Hyperdrive's connection
// string rather than talking to Neon directly.
import { Client } from "pg";

/** Opens a new Postgres client against the given connection string (in
 * production, `env.HYPERDRIVE.connectionString`; locally, `DATABASE_URL`
 * from `.dev.vars`, since Hyperdrive's local mode needs its own separate
 * setup), with an error listener attached before any query runs. Without
 * that listener, a connection dropped mid-request throws as an
 * *unhandled* error and crashes the whole Worker invocation instead of
 * surfacing as an ordinary, recoverable tool error. Callers must always
 * `await client.end()` in a `finally` block — or use `forTenant` below,
 * which does this for you. */
export async function openDbClient(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err);
  });
  await client.connect();
  return client;
}

/**
 * Opens a connection to one specific database, sets this request's tenant
 * for every row-level security policy to check against, runs `fn`, and
 * commits or rolls back. This is the low-level primitive — tools never
 * call it directly; they call `forTenant` from `./tenant-router` instead,
 * which first decides *which* database's connection string to pass in
 * (the shared Hyperdrive config, or a dedicated enterprise tenant's own),
 * so no tool needs to know which tier its caller is on.
 *
 * `set_config('app.tenant_id', ..., true)` is scoped to the current
 * transaction (that's what the final `true` means) — it's unset the
 * moment this transaction ends, so a connection Hyperdrive reuses for a
 * later, different tenant's request never inherits a stale value.
 */
export async function withTenantConnection<T>(
  connectionString: string,
  orgId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = await openDbClient(connectionString);
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}
