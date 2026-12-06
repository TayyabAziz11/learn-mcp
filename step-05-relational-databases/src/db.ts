// A fresh node-postgres (pg) Client per call, never a module-level pool —
// same reasoning as the factory-per-request pattern from step 1: nothing
// request-specific (and a live database connection is exactly that) can
// live at module scope on a stateless Worker. Step 6 adds Hyperdrive,
// which pools and caches connections at the edge; until then, each tool
// call opens its own connection and always closes it.
import { Client } from "pg";

/** Opens a new Postgres client against DATABASE_URL, with an error
 * listener attached before any query runs. Without that listener, a
 * connection dropped mid-request throws as an *unhandled* error and
 * crashes the whole Worker invocation instead of surfacing as an
 * ordinary, recoverable tool error. Callers must always `await client.end()`
 * in a `finally` block. */
export async function openDbClient(databaseUrl: string): Promise<Client> {
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => {
    console.error("Postgres client error:", err);
  });
  await client.connect();
  return client;
}
