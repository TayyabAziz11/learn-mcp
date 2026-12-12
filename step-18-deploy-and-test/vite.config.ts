import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // @modelcontextprotocol/core imports the "zod/v4" subpath, while
    // better-auth and our own code import plain "zod". Both resolve to zod
    // 4.x, but as separate module instances whose classes (e.g. ZodLazy)
    // aren't recognized by each other, which crashes the Worker at startup
    // with "ZodLazy is not a constructor". One alias, one shared copy.
    alias: { "zod/v4": "zod" },
  },
  // BETTER_AUTH_URL in .dev.vars is http://localhost:8787, and OAuth
  // redirects must match it.
  server: { port: 8787, strictPort: true },
});
