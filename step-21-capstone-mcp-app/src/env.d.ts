// Env values that cloudflare.config.ts doesn't declare, so `cf workers types`
// can't infer them: the optional Google sign-in credentials (unset unless
// Google sign-in is configured, so not required secrets) and DATABASE_URL,
// which only the tests read, from .dev.vars.
declare namespace Cloudflare {
  interface Env {
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
    DATABASE_URL: string;
  }
}
