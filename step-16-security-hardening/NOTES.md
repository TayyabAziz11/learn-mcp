# Step 16 notes: Security hardening

Live `/mcp` URL: https://learn-mcp-step-16.hamzakhanlh207.workers.dev/mcp
Route: FDE Hackathon

## What I built

- A threat model with a test for each risk: `SECURITY.md`.
- An audit log (`src/audit.ts`, `audit.test.ts`).
- Rate limits, including on sign-in (`auth-rate-limit.test.ts`).
- Sealed, expiring confirmations for destructive actions
  (`src/confirmations.ts`, `confirmations.test.ts`).
- Token scopes checked on every call (`scopes.test.ts`), schema validation
  (`schema-validation.test.ts`) and stored text kept apart from
  instructions (`src/text-safety.ts`).
- The cross-tenant suite kept green (`tenant-isolation.test.ts`).
- Deployed as its own Worker, `learn-mcp-step-16`, and tested in Claude and
  ChatGPT (commit `f5f7eb7`, 2026-12-11).

## Screenshots

- `claude.png`, `chatgpt.png`: the step working in each client.

## Reflection

- **What I learned:** The most surprising risk was that a confirmation could be manipulated or replayed unless the server validates it and seals it.
- **What was hard, and how I got past it:** Combining authorization scopes, rate limiting, audit logging and sealed confirmations without breaking the tools that already worked.
- **What I will learn next on my own:** Penetration testing, threat modelling and production security monitoring.
