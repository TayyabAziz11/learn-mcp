import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

// .dev.vars is loaded into the Worker's own bindings automatically (that's
// how tests already read env.DATABASE_URL), but @cloudflare/vitest-plugin's
// Hyperdrive-local-connection-string lookup reads plain process.env
// directly, before any binding exists — so it needs these two vars loaded
// into the Node process running vitest itself, not just the worker. This
// reads .dev.vars's simple KEY=VALUE lines (skipping blanks and #comments)
// without pulling in a dotenv dependency.
function loadDevVarsIntoProcessEnv(): void {
  const devVarsPath = path.join(__dirname, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return;
  for (const line of fs.readFileSync(devVarsPath, "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) process.env[match[1]] ??= match[2];
  }
}
loadDevVarsIntoProcessEnv();

// Workers AI ("ai" binding) has no local simulator at all — unlike every
// other binding here, Miniflare always reaches the real service for it,
// which means local tests would need a Cloudflare login just to start up,
// even though test code never calls it (EMBEDDINGS_PROVIDER=test selects
// the deterministic test embedder in src/embeddings.ts before env.AI.run()
// is ever reached — see getEmbedder). So tests run against a copy of
// wrangler.jsonc with the "ai" entry stripped out, written once to a temp
// file; production and `wrangler dev` still read the real wrangler.jsonc
// unchanged.
/** Strips // line comments from JSONC, but not occurrences of "//" inside
 * a string literal (e.g. wrangler.jsonc's "https://..." URLs) — a plain
 * regex would wrongly truncate those. */
function stripJsonComments(text: string): string {
  let result = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      result += ch;
      if (ch === "\\") {
        result += text[++i];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      result += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      result += "\n";
    } else {
      result += ch;
    }
  }
  return result;
}

function writeTestWranglerConfig(): string {
  const raw = fs.readFileSync(path.join(__dirname, "wrangler.jsonc"), "utf8");
  const config = JSON.parse(stripJsonComments(raw));
  delete config.ai;
  // Tests run against the top-level (dev) config only; the staging and
  // production sections carry their own "ai" bindings and real resource IDs.
  delete config.env;
  // Written next to wrangler.jsonc, not to os.tmpdir(): wrangler resolves
  // this config's own relative paths (e.g. "main") against the config
  // file's directory, so moving it elsewhere would break that resolution.
  // Git-ignored (see .gitignore) since it's regenerated on every test run.
  const configPath = path.join(__dirname, ".vitest-wrangler.jsonc");
  fs.writeFileSync(configPath, JSON.stringify(config));
  return configPath;
}
const testWranglerConfigPath = writeTestWranglerConfig();

export default defineConfig({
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
        wrangler: { configPath: testWranglerConfigPath },
        miniflare: {
          // Selects the deterministic test embedder (src/embeddings.ts)
          // instead of the real @cf/baai/bge-m3 model, so tests and CI
          // need no network call and no Cloudflare login.
          bindings: { TEST_MIGRATIONS: migrations, EMBEDDINGS_PROVIDER: "test" },
        },
      };
    }),
  ],
});
