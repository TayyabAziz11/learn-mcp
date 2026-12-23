// Better Auth, configured as this server's OAuth authorization server.
// Created once at module scope (the `cloudflare:workers` import gives
// direct access to this Worker's bindings, so there's no need to thread
// `env` through a per-request AsyncLocalStorage just for auth, the way the
// notes tools do for KV).
//
// Plugins:
//   - jwt(): required by mcp() so access tokens are signed JWTs (needed for
//     requireMcpAuth to verify them locally against the JWKS, with no
//     database round trip per request). Its own /token route and
//     set-auth-jwt header are disabled: we only want it for MCP tokens.
//   - organization(): every user belongs to a company (a "tenant"), with a
//     role of "member" or "admin". creatorRole is set to "admin" so this
//     step never produces Better Auth's default "owner" role, matching the
//     two roles this step's README asks for. Users can't create further
//     organizations themselves (allowUserToCreateOrganization: false) — the
//     only org a user gets is the personal one created for them below.
//   - mcp(): the OAuth 2.1 provider itself (do not also add oauthProvider()).
//     Binds issued tokens to this server's /mcp resource, and embeds the
//     signed-in user's organization id as a custom "orgId" claim so /mcp
//     never has to trust a client-supplied company. The user's ROLE is
//     deliberately left out of the token: a tool handler always re-reads it
//     fresh from the membership table (see getCallerContext in index.ts), so
//     a demotion or removal takes effect on the user's very next call
//     instead of waiting for the token to expire.
//   - cimd(): Client ID Metadata Documents, the spec's preferred client
//     registration method. Needs a Workers-safe fetch transport (CIMD's own
//     Node transport doesn't run here) — see cimd-transport.ts.
//
// socialProviders.google (below — a core config option, not a plugin): lets
// a user sign in with their Google account instead of email/password. Only
// registered when both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set, so
// a learner who hasn't created a Google OAuth client yet still gets a
// working email/password flow with no startup failure. A Google sign-in
// creates the user's personal company exactly like email sign-up does (the
// same databaseHooks below run for every new user regardless of provider) —
// the sign-in method never affects tenancy.
import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResourceWorkers } from "./cimd-transport";

function personalOrgSlug(userId: string): string {
  return `personal-${userId}`.toLowerCase();
}

// `env` here comes from the `cloudflare:workers` module, which only has
// real bindings when this code runs inside the Worker. Better Auth's own
// CLI (`npx auth generate`, used below to produce the D1 migration) loads
// this same file through a bundler that stubs that module out instead of
// leaving the binding unset, so `env.BETTER_AUTH_URL` there is not always
// `undefined` — it can come back as the literal string "undefined". A
// plain `??` fallback doesn't catch that, so check the value is actually
// a usable URL instead of just checking it's present.
function resolveBaseURL(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  try {
    new URL(value);
    return value;
  } catch {
    return fallback;
  }
}

const baseURL = resolveBaseURL(env.BETTER_AUTH_URL, "http://localhost:8787");
// Better Auth's CLI (npx auth generate) needs some string here to build the
// schema, but never signs anything with it. A random-per-process fallback
// was tried here first, but the deployed Workers runtime rejects any
// module-scope call that generates randomness (error 10021,
// https://developers.cloudflare.com/workers/observability/errors/#validation-errors-10021)
// — betterAuth({...}) below is built once at module scope, so `secret` has
// to be ready before any request handler runs, which rules out deferring
// the randomness into one. So the fallback is this fixed, named placeholder
// instead: a missing secret must still never fail open (a predictable
// *signing* secret would let anyone forge tokens), so index.ts's fetch
// handler checks for this exact value on every request and refuses to
// serve any of them when it's still in place, rather than silently signing
// with it.
export const MISSING_BETTER_AUTH_SECRET = "unset-better-auth-secret-placeholder";
const secret = env.BETTER_AUTH_SECRET || MISSING_BETTER_AUTH_SECRET;

// The canonical MCP resource identifier, bound into every issued access
// token. Exported so index.ts can pass the exact same value to
// requireMcpAuth — otherwise it defaults to the server's base URL, not
// this /mcp suffix, and the 401 challenge points at the wrong protected
// resource metadata document.
export const mcpResource = `${baseURL}/mcp`;

// This server's three OAuth scopes, coarse on purpose (one per privilege
// tier, not one per tool): SCOPE_READ covers every readOnlyHint:true tool,
// SCOPE_WRITE every other non-admin tool, SCOPE_ADMIN the company-admin
// tools (src/index.ts's own `caller.role !== "admin"` checks name exactly
// which). A scope is a coarse, client-facing "is this connection even
// allowed to attempt writes/admin actions" gate, enforced once at the
// transport layer before a tool handler runs at all — it is NOT a
// replacement for that live database role check, which stays the real,
// per-request, per-company authority decision (a token can hold
// SCOPE_ADMIN and still get a 403 from a tool if the caller's membership
// row says "member" today). See index.ts's scopeChallenge wiring and this
// step's SECURITY.md, risk 5.
export const SCOPE_READ = "read";
export const SCOPE_WRITE = "write";
export const SCOPE_ADMIN = "admin";
// Better Auth's own default scope list (its mcp() plugin's documented
// default, kept explicit here rather than omitted) plus this server's
// three. Replacing rather than extending that default would silently
// drop "openid"/"profile"/"email" from the provider's recognized-scope
// set, which makes an authorize request for them resolve to an empty
// effective scope set and skip the consent screen entirely instead of
// erroring — exactly the regression caught by this step's own
// src/test-auth-helpers.ts (its /oauth2/authorize call requests "openid
// profile email" and asserts it lands on /consent).
export const MCP_SCOPES: string[] = ["openid", "profile", "email", "offline_access", SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN];

// Both must be set for Google sign-in to be offered; a partially-set pair
// (e.g. an id with no secret) is treated the same as neither being set,
// rather than being passed on to Better Auth to fail on at request time.
const googleClientId = env.GOOGLE_CLIENT_ID;
const googleClientSecret = env.GOOGLE_CLIENT_SECRET;
export const googleSignInEnabled = Boolean(googleClientId && googleClientSecret);

export const auth = betterAuth({
  baseURL,
  secret,
  database: env.DB,
  // Step 16, prompt 6: "no rate limit yet on sign-in attempts" (SECURITY.md
  // risk #9). Better Auth already ships a strict built-in rule for
  // /sign-in, /sign-up, /change-password and /change-email (3 requests per
  // 10 seconds per IP) — enabled by default only in production
  // (`enabled: options.rateLimit?.enabled ?? isProduction`), so it's
  // explicit here rather than relying on NODE_ENV. storage: "database"
  // (not the default "memory") because a Worker has many short-lived
  // isolates at the edge: an in-memory counter is per-isolate, so a brute
  // force spread across isolates would barely be limited at all — the
  // shared D1 database is the one thing every request actually sees.
  rateLimit: {
    enabled: true,
    storage: "database",
    // The actual credential-stuffing vector is /sign-in, which keeps
    // Better Auth's strict built-in default (3 requests per 10 seconds,
    // getDefaultSpecialRules() in its own rate-limiter module) untouched
    // below. /sign-up shares that same default rule, but this server's own
    // test suite creates a fresh throwaway company for nearly every test
    // (test-auth-helpers.ts's createAuthorizedUser) — hundreds of sign-ups
    // in one run, all from the same "no trusted client IP" fallback bucket
    // the Workers test runtime gives every request. A mass-fake-account
    // nuisance is a real but much smaller risk than brute-forcing a known
    // account's password, so /sign-up alone gets a looser, test-friendly
    // rule instead of inheriting the shared default.
    // /oauth2/token gets the same loose rule. A token exchange only works
    // with a one-time authorization code plus its PKCE verifier, so a
    // limit there guards no guessable secret. But the default rule (100
    // per 10 seconds) only resets after 10 quiet seconds, and the test
    // suite's steady stream of sign-ins from one IP never gives it those,
    // so step 21's CI failed with 429s on the token exchange.
    customRules: {
      "/sign-up/*": { window: 10, max: 1000 },
      "/oauth2/token": { window: 10, max: 1000 },
    },
  },
  // The simplest sign-in method a learner can test end to end locally,
  // with no third-party provider to register. Google sign-in (below) is
  // optional; enterprise SSO is this step's optional Prompt 9.
  emailAndPassword: {
    enabled: true,
  },
  ...(googleSignInEnabled
    ? {
        socialProviders: {
          google: {
            clientId: googleClientId as string,
            clientSecret: googleClientSecret as string,
          },
        },
      }
    : {}),
  databaseHooks: {
    user: {
      create: {
        // A first sign-in creates the user's personal company. The
        // server-side form of createOrganization (no session headers)
        // lets us pass userId directly, since there's no session yet
        // mid-signup.
        after: async (user) => {
          await auth.api.createOrganization({
            body: {
              name: `${user.name || user.email}'s company`,
              slug: personalOrgSlug(user.id),
              userId: user.id,
            },
          });
        },
      },
    },
  },
  plugins: [
    jwt({
      disableSettingJwtHeader: true,
      disabledPaths: ["/token"],
    }),
    organization({
      creatorRole: "admin",
      allowUserToCreateOrganization: false,
    }),
    mcp({
      resource: mcpResource,
      // A client that requests no explicit "scope" falls back to this full
      // list (Better Auth's own documented default), so existing
      // connectors (Claude, ChatGPT) that never request a scope keep
      // working unchanged with full access — scope minimization here is
      // opt-in step-up, not a breaking default. See the SCOPE_* comment
      // above and this step's SECURITY.md.
      scopes: MCP_SCOPES,
      loginPage: "/sign-in",
      consentPage: "/consent",
      customAccessTokenClaims: async ({ user }) => {
        if (!user) return {};
        // A user who belongs to more than one company picks which one this
        // connection speaks for on the consent page (src/pages.ts), which
        // calls Better Auth's own /organization/set-active with the
        // browser's session — that write lands in session.activeOrganizationId,
        // not on the user record, so the most recently updated session is
        // read directly here rather than passed into this callback (Better
        // Auth doesn't hand the session to customAccessTokenClaims, only
        // the user). A user who has never picked one (a single-company user,
        // or one who authorized before this step existed) falls back to
        // their oldest membership, same as before.
        const activeSession = await env.DB.prepare(
          `SELECT activeOrganizationId FROM session
           WHERE userId = ? AND activeOrganizationId IS NOT NULL
           ORDER BY updatedAt DESC LIMIT 1`,
        )
          .bind(user.id)
          .first<{ activeOrganizationId: string }>();
        let orgId = activeSession?.activeOrganizationId;
        if (orgId) {
          // The picked company might not be a live membership any more
          // (removed between picking and the token being minted) — don't
          // trust a stale session value.
          const stillMember = await env.DB.prepare(
            "SELECT 1 FROM member WHERE userId = ? AND organizationId = ?",
          )
            .bind(user.id, orgId)
            .first();
          if (!stillMember) orgId = undefined;
        }
        if (!orgId) {
          const membership = await env.DB.prepare(
            "SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1",
          )
            .bind(user.id)
            .first<{ organizationId: string }>();
          orgId = membership?.organizationId;
        }
        if (!orgId) {
          // Shouldn't happen (every user gets a personal org on create),
          // but fail closed rather than mint a token with no company
          // context.
          throw new Error(`User ${user.id} has no organization membership`);
        }
        return { orgId };
      },
    }),
    cimd({
      fetchClientMetadataResource: fetchClientMetadataResourceWorkers,
      metadataProfile: "mcp-2026-07-28",
    }),
  ],
});
