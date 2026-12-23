import { existsSync, readFileSync } from "node:fs";
import { bindings, defineConfig, exports } from "cf/config";
// Importing the Worker with the cf-worker attribute lets TypeScript infer its
// exports, so exports.UserState is typed in code.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Stockroom Inventory (step 21). Three modes, selected with `cf ... --mode`:
// - no mode (dev): `npm run dev` and the tests. Never deployed; it uses the
//   staging resource IDs, and locally the runtime emulates D1, Durable
//   Objects and Workflows, while Hyperdrive uses .dev.vars's app_user
//   connection string to the Neon project's staging branch.
// - staging: learn-mcp-step-21-staging, deployed by CI on every merge to main.
// - production: learn-mcp-step-21, deployed only after a manual approval in CI.
// Each mode has its own D1 database and Neon branch (through its own
// Hyperdrive config), so no company's data crosses between environments.
// Secrets (BETTER_AUTH_SECRET, CONFIRMATION_SEAL_KEY) never appear here:
// `cf workers secrets update <NAME> --mode staging|production`, run by hand.

const LOCAL_HYPERDRIVE_VAR = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

/** The app_user connection string to the staging branch that local dev and
 * the tests use in place of Hyperdrive: from the environment (CI sets it) or
 * else .dev.vars. Read only in the local modes, so it never ends up in a
 * staging or production build. */
function localHyperdriveConnectionString(): string | undefined {
  if (process.env[LOCAL_HYPERDRIVE_VAR]) return process.env[LOCAL_HYPERDRIVE_VAR];
  if (!existsSync(".dev.vars")) return undefined;
  const line = readFileSync(".dev.vars", "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith(`${LOCAL_HYPERDRIVE_VAR}=`));
  return line?.slice(LOCAL_HYPERDRIVE_VAR.length + 1).trim();
}

interface ModeResources {
  workerName: string;
  authUrl: string;
  d1Name: string;
  d1Id: string;
  hyperdriveId: string;
  local: boolean;
}

const STAGING = {
  d1Name: "learn-mcp-step-21-staging-auth",
  d1Id: "c3c50a25-ea80-4087-8521-28d776b383d4",
  // Hyperdrive learn-mcp-step-21-staging: Neon project learn-mcp-step-21,
  // branch staging, as app_user, query caching off.
  hyperdriveId: "678484e73af74a31a82624721f3f139d",
};

function resourcesFor(mode: string | undefined): ModeResources {
  switch (mode) {
    case "production":
      return {
        workerName: "learn-mcp-step-21",
        authUrl: "https://learn-mcp-step-21.tayyabaziz-35ok.workers.dev",
        d1Name: "learn-mcp-step-21-auth",
        d1Id: "44603603-71a0-4778-bb2a-305a1859da0b",
        // Hyperdrive learn-mcp-step-21-production: Neon project
        // learn-mcp-step-21, branch production, as app_user, caching off.
        hyperdriveId: "96399a5f1184442c8077e6812eb71ddf",
        local: false,
      };
    case "staging":
      return {
        ...STAGING,
        workerName: "learn-mcp-step-21-staging",
        authUrl: "https://learn-mcp-step-21-staging.tayyabaziz-35ok.workers.dev",
        local: false,
      };
    // No mode (API commands such as D1 migrations), "development" (cf dev)
    // and "test" (the Vitest integration's default) all use dev.
    case undefined:
    case "development":
    case "test":
      return {
        ...STAGING,
        workerName: "learn-mcp-step-21-dev",
        // .dev.vars overrides this locally too.
        authUrl: "http://localhost:8787",
        local: true,
      };
    default:
      throw new Error(`Unknown mode "${mode}". Use --mode staging or --mode production.`);
  }
}

export default defineConfig((ctx) => {
  const r = resourcesFor(ctx.mode);
  return {
    worker: {
      name: r.workerName,
      // Not the copy date (2026-12-21): the pinned workerd's newest supported
      // date is 2026-12-15, and a newer one stops `npm test` and `cf dev`.
      compatibilityDate: "2026-12-15",
      entrypoint,
      observability: { enabled: true },
      env: {
        // Required secrets: from .dev.vars locally and from
        // `cf workers secrets update <NAME> --mode ...` when deployed.
        BETTER_AUTH_SECRET: bindings.secret(),
        CONFIRMATION_SEAL_KEY: bindings.secret(),
        BETTER_AUTH_URL: bindings.text(r.authUrl),
        // Sign-in data only (D1 holds no business data).
        DB: bindings.d1({ name: r.d1Name, id: r.d1Id }),
        // Connects as the least-privilege app_user role, never the branch
        // owner. Query caching is off on the Hyperdrive config: its cache
        // keys on query text alone, not the per-transaction app.tenant_id,
        // so one company could otherwise get another's cached rows (book
        // lesson 19.9).
        HYPERDRIVE: bindings.hyperdrive({
          id: r.hyperdriveId,
          ...(r.local ? { dev: { connectionString: localHyperdriveConnectionString() } } : {}),
        }),
        // The purchase-order approval Workflow (src/po-workflow.ts), one run
        // per order. A binding as well as an export, because tools start
        // runs and send them events through it, and the tests introspect it.
        PO_WORKFLOW: bindings.workflow({
          name: `${r.workerName}-po-approval`,
          worker: r.workerName,
          exportName: "PurchaseOrderWorkflow",
        }),
      },
      // UserState (per user: the purchase-order draft and the rate limit) is
      // reached in code as exports.UserState, named org:<orgId>:user:<userId>
      // with the tenant helper, never from tool input. SQLite storage is what
      // the free plan supports.
      exports: {
        UserState: exports.durableObject({ storage: "sqlite" }),
        PurchaseOrderWorkflow: exports.workflow({ name: `${r.workerName}-po-approval` }),
      },
    },
  };
});
