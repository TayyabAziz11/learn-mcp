import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

// Reading cloudflare.config.ts (config: true below) doesn't load .dev.vars
// into the Worker's env, so the tests' secrets and DATABASE_URL are passed
// in as bindings explicitly. They also go into this Node process's env,
// where cloudflare.config.ts looks for the local Hyperdrive connection
// string. Simple KEY=VALUE lines only, without a dotenv dependency.
function readDevVars(): Record<string, string> {
  const devVarsPath = path.join(__dirname, ".dev.vars");
  const vars: Record<string, string> = {};
  if (!fs.existsSync(devVarsPath)) return vars;
  for (const line of fs.readFileSync(devVarsPath, "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) {
      vars[match[1]] = match[2];
      process.env[match[1]] ??= match[2];
    }
  }
  return vars;
}
const devVars = readDevVars();

export default defineConfig({
  // Same alias as vite.config.ts (see its comment).
  resolve: { alias: { "zod/v4": "zod" } },
  test: {
    // Runs inside the Workers test runtime (not Node), applying the D1
    // migrations below before index.test.ts's own tests run.
    setupFiles: ["./test/apply-migrations.ts"],
    // Every test here makes real network round trips to Neon (and, for
    // the auth tests, drives a full OAuth flow through this Worker's own
    // endpoints) rather than calling a mock — the default 5s timeout is
    // tuned for in-memory tests, not this. 60s (not 30s) because a full
    // sequential run still sees occasional "socket has been closed"
    // reconnects under sustained load even with fileParallelism off below;
    // 30s left individual, otherwise-slow-but-healthy tests timing out
    // during exactly that reconnect, moving between different test files
    // run to run rather than any one test's logic being at fault.
    testTimeout: 60000,
    // Every test file opens its own real Postgres connections to Neon.
    // Running files in parallel was causing intermittent "socket has been
    // closed" errors under connection contention (the tests still passed
    // when run alone) — one file at a time avoids that without masking a
    // real bug.
    fileParallelism: false,
  },
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
      return {
        // cloudflare.config.ts in its default (dev) mode, which leaves out
        // the Workers AI binding while Vitest runs (see that file). Remote
        // bindings stay off so tests never need a Cloudflare login.
        config: true,
        remoteBindings: false,
        miniflare: {
          // Selects the deterministic test embedder (src/embeddings.ts)
          // instead of the real @cf/baai/bge-m3 model, so tests and CI
          // need no network call and no Cloudflare login.
          bindings: { ...devVars, TEST_MIGRATIONS: migrations, EMBEDDINGS_PROVIDER: "test" },
        },
      };
    }),
  ],
});
