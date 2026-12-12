// Step 16, prompt 6: "no rate limit yet ... on sign-in attempts"
// (SECURITY.md risk #9). Better Auth's own built-in rule for /sign-in is
// strict (3 requests per 10 seconds per IP — getDefaultSpecialRules() in
// its rate-limiter module) but only runs at all once src/auth.ts turns it
// on explicitly (rateLimit.enabled: true) with database storage, which
// this test proves end to end against this server's real /api/auth
// routes — not Better Auth's own unit tests, which know nothing about
// this server's config.
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser } from "./test-auth-helpers";

describe("sign-in: Better Auth's built-in rate limit, enabled with database storage", () => {
  it("429s a 4th sign-in attempt within 10 seconds, for the same account", async () => {
    const email = `rate-limit-signin-${crypto.randomUUID()}@karachifoods.test`;
    await createAuthorizedUser(email);

    const base = env.BETTER_AUTH_URL;
    const host = new URL(base).host;
    const attempt = () =>
      SELF.fetch(`${base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base, Host: host },
        // Deliberately wrong password: the rate limit runs before
        // credential checking, so three wrong attempts still count toward
        // the window the same as three right ones would.
        body: JSON.stringify({ email, password: "wrong-password" }),
      });

    const first = await attempt();
    const second = await attempt();
    const third = await attempt();
    for (const res of [first, second, third]) {
      expect(res.status).toBe(401);
    }

    const fourth = await attempt();
    expect(fourth.status).toBe(429);
  });
});
