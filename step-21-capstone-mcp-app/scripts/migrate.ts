// Applies every numbered .sql file in db/migrations/, in filename order, to
// the database named by DATABASE_URL — once each, ever. This script runs
// from your own machine (or CI later) with a direct connection to Neon; it
// is never bundled into the deployed Worker, which only ever runs queries
// the server's own tools were written to run.
//
// Each migration is applied in its own transaction, and recorded in
// schema_migrations only once that transaction (including the record insert
// itself) commits — so a migration that fails partway through never leaves
// a false "already applied" row behind.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("Set DATABASE_URL (see .dev.vars) before running migrations.");
  }

  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => {
    console.error("Postgres client error (migration run):", err);
  });
  await client.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const files = (await readdir(MIGRATIONS_DIR))
      .filter((name) => name.endsWith(".sql"))
      .sort();

    const { rows: appliedRows } = await client.query<{ filename: string }>(
      "SELECT filename FROM schema_migrations",
    );
    const applied = new Set(appliedRows.map((row) => row.filename));

    const pending = files.filter((name) => !applied.has(name));
    if (pending.length === 0) console.log("No pending migrations.");

    for (const filename of pending) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, filename), "utf8");
      console.log(`Applying ${filename} ...`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [filename]);
        await client.query("COMMIT");
        console.log(`  done.`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${filename} failed, rolled back: ${err}`);
      }
    }
    await setAppUserPassword(client);
  } finally {
    await client.end();
  }
}

/** Sets app_user's password from APP_USER_PASSWORD (.dev.vars, git-ignored)
 * on every run, so the password lives in no migration file and changing it
 * is one edit and one run. ALTER ROLE takes no query parameters, so the
 * value is quoted with escapeLiteral, never pasted into the SQL. */
async function setAppUserPassword(client: Client): Promise<void> {
  const password = process.env.APP_USER_PASSWORD;
  if (!password || password.length < 24) {
    throw new Error("Set APP_USER_PASSWORD in .dev.vars (24 characters or more) before running migrations.");
  }
  await client.query(`ALTER ROLE app_user WITH PASSWORD ${client.escapeLiteral(password)}`);
  console.log("app_user password set from APP_USER_PASSWORD.");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
