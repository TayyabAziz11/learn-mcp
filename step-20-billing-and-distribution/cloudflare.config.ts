import { existsSync, readFileSync } from "node:fs";
import { bindings, defineConfig, exports, triggers } from "cf/config";
// Importing the Worker with the cf-worker attribute lets TypeScript infer its
// exports, so exports.UserState / exports.CompanyEvents are typed in code.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Three modes (build prompts 2 and 3), selected with `cf ... --mode`:
// - no mode (dev): `npm run dev` and the tests. Never deployed; it uses the
//   staging resource IDs, and locally the runtime emulates KV, D1, queues,
//   Durable Objects and Workflows, while Hyperdrive uses .dev.vars's
//   connection string to the step-20-staging Neon branch.
// - staging: learn-mcp-step-20-staging, deployed by CI on every merge to main.
// - production: learn-mcp-step-20, deployed only after a manual approval in CI.
// Each mode gets its own KV namespace, D1 database, Neon branch (through its
// own Hyperdrive config), queues and Workflow, so no tenant data or settings
// cross between environments. Secrets (BETTER_AUTH_SECRET,
// CONFIRMATION_SEAL_KEY, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET) never
// appear here: `cf workers secrets update <NAME> --mode staging|production`,
// run by hand.

const LOCAL_HYPERDRIVE_VAR = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

/** The app_user connection string to the step-20-staging branch that local
 * dev and the tests use in place of the real Hyperdrive config: from the
 * environment (CI sets it) or else .dev.vars. Read only in the local modes,
 * so it never ends up in a staging or production build. */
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
  kvId: string;
  d1Name: string;
  d1Id: string;
  hyperdriveId: string;
  // Queue and Workflow names start with this. The mode is in every name
  // because a queue has exactly one consumer: a shared name would let one
  // environment take another's messages.
  prefix: string;
  ai: boolean;
  local: boolean;
}

const STAGING = {
  kvId: "20356b0f3a2640fd8642841191ac3488",
  d1Name: "learn-mcp-step-20-staging-auth",
  d1Id: "c96b506e-69b8-449d-b7e5-a13eb92f08de",
  hyperdriveId: "35d67de2e0ac45619d10008081a6b26d", // Neon branch step-20-staging
  prefix: "learn-mcp-step-20-staging",
};

function resourcesFor(mode: string | undefined): ModeResources {
  switch (mode) {
    case "production":
      return {
        workerName: "learn-mcp-step-20",
        authUrl: "https://learn-mcp-step-20.tayyabaziz-35ok.workers.dev",
        kvId: "2ce6892785124d6ba325ecdbf077d9e7",
        d1Name: "learn-mcp-step-20-auth",
        d1Id: "a6769fb8-386a-403f-bf92-0c3d73bc5ed5",
        hyperdriveId: "b6a2b9b7831e4fd290ce8ef8aa922ccd", // Neon project learn-mcp-step-20, branch production
        prefix: "learn-mcp-step-20",
        ai: true,
        local: false,
      };
    case "staging":
      return {
        ...STAGING,
        workerName: "learn-mcp-step-20-staging",
        authUrl: "https://learn-mcp-step-20-staging.tayyabaziz-35ok.workers.dev",
        ai: true,
        local: false,
      };
    // No mode (API commands such as D1 migrations), "development" (cf dev)
    // and "test" (the Vitest integration's default) all use dev.
    case undefined:
    case "development":
    case "test":
      return {
        ...STAGING,
        workerName: "learn-mcp-step-20-dev",
        // .dev.vars overrides this locally too.
        authUrl: "http://localhost:8787",
        // Workers AI has no local emulator, so binding it would make the
        // tests need a Cloudflare login just to start, though they never
        // call it (vitest.config.ts sets EMBEDDINGS_PROVIDER=test, which
        // selects the deterministic embedder in src/embeddings.ts).
        ai: mode !== "test",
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
      // Not the copy date (2026-12-19): the pinned workerd's newest supported
      // date is 2026-12-15, and a newer one stops `npm test` and `cf dev`.
      compatibilityDate: "2026-12-15",
      entrypoint,
      observability: { enabled: true },
      // Bulk order imports (src/import.ts) and event delivery
      // (src/events.ts). This one Worker consumes all four queues; the
      // queue() handler in src/index.ts routes by name suffix. Batch
      // settings are explained in steps 12 and 15; the dead-letter
      // consumers only record "ran out of retries" and must never loop.
      triggers: [
        triggers.queue({
          name: `${r.prefix}-order-imports`,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          deadLetterQueue: `${r.prefix}-order-imports-dlq`,
        }),
        triggers.queue({ name: `${r.prefix}-order-imports-dlq`, maxBatchSize: 10, maxBatchTimeout: 5, maxRetries: 0 }),
        triggers.queue({
          name: `${r.prefix}-events`,
          maxBatchSize: 1,
          maxBatchTimeout: 5,
          maxRetries: 3,
          deadLetterQueue: `${r.prefix}-events-dlq`,
        }),
        triggers.queue({ name: `${r.prefix}-events-dlq`, maxBatchSize: 10, maxBatchTimeout: 5, maxRetries: 0 }),
      ],
      env: {
        // Required secrets: values come from .dev.vars locally and from
        // `cf workers secrets update <NAME> --mode ...` when deployed.
        BETTER_AUTH_SECRET: bindings.secret(),
        CONFIRMATION_SEAL_KEY: bindings.secret(),
        // Stripe test-mode keys (step 20). Read only by src/billing/stripe.ts.
        STRIPE_SECRET_KEY: bindings.secret(),
        STRIPE_WEBHOOK_SECRET: bindings.secret(),
        BETTER_AUTH_URL: bindings.text(r.authUrl),
        // Set to "test" only by vitest.config.ts, to select the
        // deterministic test embedder (src/embeddings.ts).
        EMBEDDINGS_PROVIDER: bindings.text(""),
        // Sign-in data only (D1 holds no business data).
        DB: bindings.d1({ name: r.d1Name, id: r.d1Id }),
        // Connects as the least-privilege app_user role, never the branch
        // owner. Query caching is off on every Hyperdrive config: its cache
        // keys on query text alone, not the per-transaction app.tenant_id
        // setting, so one company could otherwise get another's cached
        // rows (book lesson 19.9). HYPERDRIVE_ENTERPRISE stays out, as in
        // steps 11 to 17.
        HYPERDRIVE: bindings.hyperdrive({
          id: r.hyperdriveId,
          ...(r.local ? { dev: { connectionString: localHyperdriveConnectionString() } } : {}),
        }),
        // Per-company settings cache (src/settings.ts), keyed with tenantKey.
        SETTINGS_KV: bindings.kv({ id: r.kvId }),
        ORDER_IMPORTS: bindings.queue({ name: `${r.prefix}-order-imports` }),
        EVENTS: bindings.queue({ name: `${r.prefix}-events` }),
        // generate_sales_report (src/sales-report-workflow.ts). Kept as a
        // binding, not only an export, because the test harness can
        // introspect a Workflow only through a binding.
        SALES_REPORT_WORKFLOW: bindings.workflow({
          name: `${r.prefix}-sales-report`,
          worker: r.workerName,
          exportName: "GenerateSalesReportWorkflow",
        }),
        // Embeddings with @cf/baai/bge-m3 (src/embeddings.ts).
        ...(r.ai ? { AI: bindings.ai({}) } : {}),
      },
      // UserState (per user) and CompanyEvents (per company) are reached in
      // code as exports.UserState / exports.CompanyEvents from
      // cloudflare:workers (typed), named with the step 7 tenant helpers,
      // never from tool input. SQLite storage is what the free plan supports.
      // CompanyUsage (step 20) counts each company's monthly usage against
      // its plan, named org:<orgId>.
      exports: {
        UserState: exports.durableObject({ storage: "sqlite" }),
        CompanyEvents: exports.durableObject({ storage: "sqlite" }),
        CompanyUsage: exports.durableObject({ storage: "sqlite" }),
        GenerateSalesReportWorkflow: exports.workflow({ name: `${r.prefix}-sales-report` }),
      },
    },
  };
});
