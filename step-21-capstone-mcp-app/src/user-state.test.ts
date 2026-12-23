// The UserState Durable Object (src/user-state.ts): an exact per-user rate
// limit, and the naming that keeps one user's object apart from another's.
// The purchase-order draft's tests join these in build prompt 6.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser } from "./test-auth-helpers";
import { callTool, resultText } from "./test-mcp-helpers";

describe("rate limit", () => {
  it("one user's exhausted limit never affects another user's", async () => {
    const stubA = exports.UserState.getByName(`org:rl-a:user:${crypto.randomUUID()}`);
    const stubB = exports.UserState.getByName(`org:rl-b:user:${crypto.randomUUID()}`);
    for (let i = 0; i < 20; i++) expect((await stubA.checkRateLimit()).allowed).toBe(true);
    const exhausted = await stubA.checkRateLimit();
    expect(exhausted.allowed).toBe(false);
    expect(exhausted.retryAfterSeconds).toBeGreaterThan(0);
    expect((await stubB.checkRateLimit()).allowed).toBe(true);
  });

  it("lets exactly 20 of 25 simultaneous calls through, never more", async () => {
    const stub = exports.UserState.getByName(`org:concurrent:user:${crypto.randomUUID()}`);
    // Promise.all sends all 25 before any resolves. The object handles them
    // one at a time, so none reads a stale count.
    const results = await Promise.all(Array.from({ length: 25 }, () => stub.checkRateLimit()));
    expect(results.filter((r) => r.allowed)).toHaveLength(20);
  });

  it("a write tool refuses the 21st call in a minute with a retry time, through the real /mcp path", async () => {
    const manager = await createAuthorizedUser(`rl-tool-${crypto.randomUUID()}@karachifoods.test`);
    for (let i = 0; i < 20; i++) {
      const ok = await callTool(manager.accessToken, "update_company_settings", { reminderIntervalHours: 24 });
      expect(ok.result.isError).toBeFalsy();
    }
    const refused = await callTool(manager.accessToken, "update_company_settings", { reminderIntervalHours: 24 });
    expect(refused.result.isError).toBe(true);
    expect(resultText(refused)).toMatch(/^429: Rate limit reached .* Try again in \d+ second/);
  });
});
