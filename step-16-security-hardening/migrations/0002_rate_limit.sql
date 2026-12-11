-- Step 16, prompt 6: enabling rateLimit: { storage: "database" } in
-- src/auth.ts needs a "rateLimit" table, matching @better-auth/core's own
-- rateLimitSchema (key: string, count: number, lastRequest: number of
-- milliseconds) and this file's own "id text primary key" convention for
-- every other model.
--
-- Written by hand, not by `npx auth generate`: that command fails for this
-- D1 setup specifically — `adapter.createSchema(...).then is not a
-- function` (no --adapter flag; D1's real adapter is picked up from
-- src/auth.ts's `database: env.DB`, and its createSchema isn't the
-- promise-returning shape the CLI expects), or "Only kysely adapter is
-- supported for migrations" (with --adapter kysely; generateKyselySchema
-- tries to connect to a real database to diff against, which a mock
-- adapter has none of). Both are CLI/adapter plumbing issues, not a sign
-- the schema itself is wrong — it's the same five columns Better Auth's
-- own database-storage rate limiter reads and writes
-- (node_modules/better-auth/dist/api/rate-limiter/index.mjs).
create table "rateLimit" ("id" text not null primary key, "key" text not null, "count" integer not null, "lastRequest" integer not null);

create index "rateLimit_key_idx" on "rateLimit" ("key");
