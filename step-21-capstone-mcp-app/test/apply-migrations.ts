// Runs once before the test file's own tests, inside the Workers test
// runtime: applies Better Auth's D1 schema (migrations/0001_better_auth.sql)
// to the test environment's D1 database, exactly as a real deploy would via
// `wrangler d1 migrations apply`. Without this, every auth call in tests
// fails with "Database schema mismatch" against an empty database.
import { applyD1Migrations, env } from "cloudflare:test";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    TEST_MIGRATIONS: Array<{ name: string; queries: string[] }>;
  }
}

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
