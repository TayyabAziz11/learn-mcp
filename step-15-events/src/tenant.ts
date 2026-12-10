// The one tenant module every handler goes through. Resolves
// { orgId, userId, role, tier } once per request from the verified token
// and the database, never from tool input — no tool, resource or prompt
// in this server ever accepts a company or user ID as an argument (book
// lesson 18.10). Also holds the tenant-scoped naming helpers every later
// step (KV, Durable Objects, queues, Workflows, tasks, events) reuses, so
// two companies can never collide on the same key, object name or
// background-work envelope.
import { AsyncLocalStorage } from "node:async_hooks";

export type TenantTier = "shared" | "enterprise";

/** The verified facts about who is calling, available to every tool,
 * resource and prompt handler for the request currently in flight. */
export interface TenantContext {
  env: Env;
  userId: string;
  orgId: string;
  role: string;
  tier: TenantTier;
  /** Only set when tier is "enterprise": the name of this company's own
   * Hyperdrive binding on `env` (see tenant-router.ts). */
  databaseBindingName: string | null;
}

const tenantStorage = new AsyncLocalStorage<TenantContext>();

/** Runs `fn` with `ctx` as the tenant context every `getCaller()` call
 * inside it sees — called once, by the request handler, immediately after
 * the token and membership are verified. */
export function runWithTenant<T>(ctx: TenantContext, fn: () => T): T {
  return tenantStorage.run(ctx, fn);
}

/** Reads the verified tenant context for the request currently in flight.
 * Throws outside of `runWithTenant`'s callback — i.e. outside an
 * authenticated /mcp request — so a tool can never silently run without
 * one. */
export function getCaller(): TenantContext {
  const ctx = tenantStorage.getStore();
  if (!ctx) {
    throw new Error("getCaller() called outside of an authenticated /mcp request");
  }
  return ctx;
}

/** Builds a tenant-scoped key for Workers KV (or any other flat key-value
 * store this server uses), e.g. `tenantKey(ctx, "settings")` ->
 * `"org:<orgId>:settings"`. Every KV read or write in this server and
 * every later step must build its key this way — never a bare key — so
 * two companies can never share a cache entry (book lesson 18.12). */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  return ["org", ctx.orgId, ...parts].join(":");
}

/** Builds a tenant-scoped Durable Object name for per-user state (drafts,
 * rate limits, live sessions — from step 11 on): `"org:<orgId>:user:<userId>"`.
 * For company-wide state instead of per-user (step 15's CompanyEvents),
 * use `tenantCompanyObjectName` below. Never built from tool input —
 * always from the verified tenant context. */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/** Builds a tenant-scoped Durable Object name for company-wide state
 * (step 15 on): `"org:<orgId>"`, with no user segment, so every member of
 * a company reaches the same object — needed for CompanyEvents, where
 * fanning a company-wide event out to every subscriber needs one shared
 * place to look them up, not one object per member with no index that
 * lists them. Never built from tool input. */
export function tenantCompanyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  return `org:${ctx.orgId}`;
}

/** Carried with every queue message, Workflow run, task and event (from
 * step 12 on), and re-checked by the handler before any consequential
 * action — never trusted as proof that the user is still allowed, only as
 * a pointer to re-verify (book lesson 18.14). `requestId` ties the
 * background work back to the request that started it, for logs and
 * idempotency keys. */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function toTenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId">, requestId: string): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}
