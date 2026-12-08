import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig({
  test: {
    // Runs inside the Workers test runtime (not Node), applying the D1
    // migrations below before index.test.ts's own tests run.
    setupFiles: ["./test/apply-migrations.ts"],
    // Every test here makes real network round trips to Neon (and, for
    // the auth tests, drives a full OAuth flow through this Worker's own
    // endpoints) rather than calling a mock — the default 5s timeout is
    // tuned for in-memory tests, not this.
    testTimeout: 30000,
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
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations },
        },
      };
    }),
  ],
});
