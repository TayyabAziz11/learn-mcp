import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig({
  test: {
    // Runs inside the Workers test runtime (not Node), applying the D1
    // migrations below before index.test.ts's own tests run.
    setupFiles: ["./test/apply-migrations.ts"],
    // Every test file opens real Postgres connections to Neon; running
    // files in parallel caused intermittent connection drops under load
    // (see step 7's vitest.config.ts and TENANCY.md for the same fix).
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
